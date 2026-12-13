use crate::release_metadata::{
    CHECKSUMS_BYTES, METADATA_BYTES, PACKAGE_BYTES, SIGNATURE_BYTES, SignedRelease,
    calendar_version, display_version,
};
use semver::Version;
use serde::Serialize;
use std::{sync::Arc, time::Duration};
use tauri::{
    AppHandle, State,
    utils::{config::BundleType, platform::bundle_type},
};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

const RELEASES: &str = "https://github.com/MohamedElashri/raqsh/releases/download";
const PUBLIC_KEY: Option<&str> = option_env!("RAQSH_UPDATER_PUBLIC_KEY");
const MAX_METADATA_BYTES: usize = 256 * 1024;
type DownloadError = Box<dyn std::error::Error + Send + Sync>;

fn ensure_public_updates() -> Result<(), String> {
    match include_str!("../generated/edition") {
        "noncommercial" | "trial" | "managed" => Ok(()),
        _ => Err("Commercial edition updates are available from your Ko-fi order.".into()),
    }
}

pub(crate) fn public_key() -> Option<String> {
    ensure_public_updates().ok()?;
    #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
    if fixture_origin().is_some() {
        return std::env::var("RAQSH_TEST_UPDATE_KEY").ok();
    }
    PUBLIC_KEY
        .filter(|key| !key.trim().is_empty())
        .map(str::to_owned)
}

#[cfg(all(target_os = "macos", feature = "macos-live-test"))]
fn fixture_origin() -> Option<String> {
    if !std::env::args_os().any(|arg| arg == "--macos-live=updater") {
        return None;
    }
    let port: u16 = std::env::var("RAQSH_TEST_UPDATE_PORT").ok()?.parse().ok()?;
    Some(format!("https://127.0.0.1:{port}"))
}

#[derive(Default)]
pub struct Updates(Mutex<Session>);

#[derive(Default)]
enum Session {
    #[default]
    Idle,
    Current,
    Available(Box<Update>),
    Downloaded(Box<Update>, Arc<VerifiedRelease>),
    Installed(String),
}

struct VerifiedRelease {
    signed: SignedRelease,
    package: Vec<u8>,
    schema: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    current_version: String,
    version: Option<String>,
    stage: &'static str,
}

fn package_asset() -> Option<&'static str> {
    match bundle_type() {
        Some(BundleType::App) => Some("raqsh-macos-universal.app.tar.gz"),
        Some(bundle @ (BundleType::Deb | BundleType::Rpm)) => {
            // The user archive has the same binaries as the DEB. Only a system
            // installation should hand updates to the native package manager.
            let executable = std::env::current_exe().ok()?;
            if executable.parent()? != std::path::Path::new("/usr/bin") {
                return None;
            }
            Some(if bundle == BundleType::Deb {
                "raqsh-linux-x86_64.deb"
            } else {
                "raqsh-linux-x86_64.rpm"
            })
        }
        _ => None,
    }
}

impl Session {
    fn info(&self, app: &AppHandle) -> UpdateInfo {
        let (stage, version) = match self {
            Self::Idle if package_asset().is_none() || public_key().is_none() => ("disabled", None),
            Self::Idle => ("idle", None),
            Self::Current => ("current", None),
            Self::Available(update) => ("available", Some(update.version.clone())),
            Self::Downloaded(update, _) => ("downloaded", Some(update.version.clone())),
            Self::Installed(version) => ("installed", Some(version.clone())),
        };
        UpdateInfo {
            current_version: display_version(&app.package_info().version),
            version: version.map(|version| {
                Version::parse(&version).map_or(version, |version| display_version(&version))
            }),
            stage,
        }
    }
}

#[tauri::command]
pub async fn update_info(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateInfo, String> {
    Ok(updates.0.lock().await.info(&app))
}

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateInfo, String> {
    ensure_public_updates()?;
    let mut session = updates
        .0
        .try_lock()
        .map_err(|_| "An update action is already running.")?;
    if matches!(*session, Session::Downloaded(..) | Session::Installed(_)) {
        return Ok(session.info(&app));
    }
    *session = match available_update(&app).await? {
        Some(update) => Session::Available(Box::new(update)),
        None => Session::Current,
    };
    Ok(session.info(&app))
}

async fn available_update(app: &AppHandle) -> Result<Option<Update>, String> {
    let (Some(asset), Some(key)) = (package_asset(), public_key()) else {
        return Err("Updates require a signed release build of Raqsh.".into());
    };
    let builder = app
        .updater_builder()
        .pubkey(key)
        .version_comparator(|current, release| {
            release.version.pre.is_empty() && release.version.cmp_precedence(&current).is_gt()
        });
    let endpoint = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config["endpoints"].get(0)?.as_str())
        .ok_or("The update endpoint is missing.")?
        .parse::<tauri::Url>()
        .map_err(|error| error.to_string())?;
    let release_root = RELEASES.to_owned();
    #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
    let (endpoint, release_root) = if let Some(origin) = fixture_origin() {
        let endpoint = format!("{origin}/latest.json")
            .parse::<tauri::Url>()
            .map_err(|error| error.to_string())?;
        (endpoint, format!("{origin}/download"))
    } else {
        (endpoint, release_root)
    };
    let updater = builder
        .build()
        .map_err(|error| format!("Could not start the update check. {error}"))?;
    let metadata = fetch(
        endpoint,
        Duration::from_secs(15),
        "application/json",
        MAX_METADATA_BYTES,
    )
    .await
    .map_err(|error| format!("Could not check GitHub for updates. {error}"))?;
    let metadata = serde_json::from_slice(&metadata)
        .map_err(|error| format!("Could not read the update metadata. {error}"))?;
    let result = updater
        .restore_update(metadata)
        .map_err(|error| format!("Could not read the update metadata. {error}"))?;
    if let Some(update) = &result {
        let version = Version::parse(&update.version).map_err(|error| error.to_string())?;
        let public_version = calendar_version(&version).ok_or("Unsupported update version.")?;
        let expected = format!("{release_root}/v{public_version}/{asset}");
        if update.download_url.as_str() != expected {
            return Err("The update points to an unexpected release asset.".into());
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn discard_update(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateInfo, String> {
    ensure_public_updates()?;
    let mut session = updates
        .0
        .try_lock()
        .map_err(|_| "An update action is already running.")?;
    if matches!(*session, Session::Downloaded(..)) {
        *session = Session::Idle;
    }
    Ok(session.info(&app))
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    updates: State<'_, Updates>,
) -> Result<UpdateInfo, String> {
    ensure_public_updates()?;
    let mut session = updates
        .0
        .try_lock()
        .map_err(|_| "An update action is already running.")?;
    let Session::Available(update) = &*session else {
        return Err("Check for an available update first.".into());
    };
    let verified = download_release(update)
        .await
        .map_err(|error| format!("Could not download and verify the update. {error}"))?;
    *session = Session::Downloaded(update.clone(), Arc::new(verified));
    Ok(session.info(&app))
}

async fn download_release(update: &Update) -> Result<VerifiedRelease, DownloadError> {
    let asset = package_asset().ok_or("Unsupported update package.")?;
    let key = public_key().ok_or("Missing release verification key.")?;
    let checksums_url = update.download_url.join("SHA256SUMS")?;
    let signature_url = update.download_url.join("SHA256SUMS.minisig")?;
    let metadata_url = update.download_url.join("RELEASE-METADATA")?;
    let timeout = Duration::from_secs(15);
    let (checksums, signature, metadata) = tokio::try_join!(
        fetch(
            checksums_url,
            timeout,
            "application/octet-stream",
            CHECKSUMS_BYTES
        ),
        fetch(
            signature_url,
            timeout,
            "application/octet-stream",
            SIGNATURE_BYTES
        ),
        fetch(
            metadata_url,
            timeout,
            "application/octet-stream",
            METADATA_BYTES
        ),
    )?;
    let package = fetch(
        update.download_url.clone(),
        Duration::from_secs(120),
        "application/octet-stream",
        PACKAGE_BYTES,
    )
    .await?;
    update.verify(&package)?;
    let signed = SignedRelease {
        checksums,
        signature,
        metadata,
    };
    let release = signed.verify(&key, asset, &package)?;
    if release.version.to_string() != update.version {
        return Err("The update version differs from the signed release metadata.".into());
    }
    Ok(VerifiedRelease {
        signed,
        package,
        schema: release.schema,
    })
}

async fn fetch(
    url: tauri::Url,
    timeout: Duration,
    accept: &str,
    limit: usize,
) -> Result<Vec<u8>, DownloadError> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(timeout)
        .user_agent(concat!("Raqsh/", env!("CARGO_PKG_VERSION")));
    #[cfg(all(target_os = "macos", feature = "macos-live-test"))]
    let client = if fixture_origin().is_some() {
        client
            .no_proxy()
            .danger_accept_invalid_certs(true)
            .danger_accept_invalid_hostnames(true)
    } else {
        client
    };
    let response = client
        .build()?
        .get(url)
        .header(reqwest::header::ACCEPT, accept)
        .send()
        .await?
        .error_for_status()?;
    read_response(response, limit).await
}

async fn read_response(
    mut response: reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, DownloadError> {
    let oversized = "The update response exceeds the download size limit.";
    if response
        .content_length()
        .is_some_and(|size| size > limit as u64)
    {
        return Err(oversized.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > limit - bytes.len() {
            return Err(oversized.into());
        }
        bytes.extend(chunk);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[tokio::test]
    async fn download_limit_accounts_for_chunked_responses() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            stream.read(&mut request).await.unwrap();
            stream.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n").await.unwrap();
        });
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("http://{address}"))
            .send()
            .await
            .unwrap();
        assert!(
            read_response(response, 4)
                .await
                .unwrap_err()
                .to_string()
                .contains("size limit")
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn metadata_limit_rejects_an_oversized_content_length_before_reading() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 1024];
            stream.read(&mut request).await.unwrap();
            let headers = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                MAX_METADATA_BYTES + 1
            );
            stream.write_all(headers.as_bytes()).await.unwrap();
        });
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("http://{address}"))
            .send()
            .await
            .unwrap();
        assert!(
            read_response(response, MAX_METADATA_BYTES)
                .await
                .unwrap_err()
                .to_string()
                .contains("size limit")
        );
        server.await.unwrap();
    }
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    updates: State<'_, Updates>,
    desktop: State<'_, crate::commands::Desktop>,
) -> Result<UpdateInfo, String> {
    ensure_public_updates()?;
    let mut session = updates
        .0
        .try_lock()
        .map_err(|_| "An update action is already running.")?;
    let Session::Downloaded(update, release) = &*session else {
        return Err("Download the update first.".into());
    };
    let schema = desktop.call(|store| store.schema_version()).await?;
    if release.schema < schema {
        return Err(format!(
            "This update supports library schema {}, but the library uses schema {schema}.",
            release.schema
        ));
    }
    let latest = available_update(&app).await?;
    if !latest.is_some_and(|latest| {
        latest.version == update.version
            && latest.download_url == update.download_url
            && latest.signature == update.signature
    }) {
        return Err("This download is no longer the current release. Discard it and check for updates again.".into());
    }
    let version = update.version.clone();
    let installer = update.clone();
    let release = release.clone();
    tauri::async_runtime::spawn_blocking(move || install(&installer, &release))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("Could not install the update. {error}"))?;
    *session = Session::Installed(version);
    Ok(session.info(&app))
}

#[cfg(target_os = "linux")]
fn install(update: &Update, release: &VerifiedRelease) -> Result<(), DownloadError> {
    let version = Version::parse(&update.version)?;
    crate::system_update::request(&release.signed, &release.package, &version)?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn install(update: &Update, release: &VerifiedRelease) -> Result<(), DownloadError> {
    // The running process may have been started before another installer replaced its bundle.
    let app = std::env::current_exe()?;
    let contents = app
        .parent()
        .and_then(std::path::Path::parent)
        .ok_or("Missing app bundle.")?;
    let plist = std::process::Command::new("/usr/libexec/PlistBuddy")
        .args(["-c", "Print CFBundleShortVersionString"])
        .arg(contents.join("Info.plist"))
        .output()?;
    if !plist.status.success() {
        return Err("Could not read the installed app version.".into());
    }
    let installed = Version::parse(std::str::from_utf8(&plist.stdout)?.trim())?;
    if !Version::parse(&update.version)?
        .cmp_precedence(&installed)
        .is_gt()
    {
        return Err(format!(
            "Raqsh {} is already installed. Check again for a newer update.",
            display_version(&installed)
        )
        .into());
    }
    let key = public_key().ok_or("Missing release verification key.")?;
    release
        .signed
        .verify(&key, "raqsh-macos-universal.app.tar.gz", &release.package)?;
    update.install(&release.package)?;
    Ok(())
}

#[tauri::command]
pub async fn restart_updated(
    app: AppHandle,
    updates: State<'_, Updates>,
    desktop: State<'_, crate::commands::Desktop>,
) -> Result<(), String> {
    ensure_public_updates()?;
    if !matches!(
        *updates
            .0
            .try_lock()
            .map_err(|_| "An update action is already running.")?,
        Session::Installed(_)
    ) {
        return Err("Install the update first.".into());
    }
    desktop.call(|store| store.require_closed_board()).await?;
    app.request_restart();
    Ok(())
}
