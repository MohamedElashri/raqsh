mod device_key;

use super::{LicenseStatus, SECONDS_PER_DAY, read_bounded, unix_seconds};
use crate::commands::{Desktop, Reply, open_web_link, write_local_file};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as BASE64};
use board_domain::Id;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::{Duration, Instant},
};
use tauri::State as TauriState;
use tokio::sync::Mutex;

const CACHE: &str = "licence-grant.json";
const TOKEN_LIMIT: usize = 4096;
const CLOCK_TOLERANCE: u64 = 120;
const AUDIENCE: &str = "raqsh.desktop.v2";

#[derive(Deserialize)]
struct Config {
    origin: String,
    keys: Vec<String>,
}

fn config() -> Reply<Config> {
    serde_json::from_str(include_str!("../../generated/licence-service.json"))
        .map_err(|_| "This build does not use the licence service.".into())
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Trial,
    Paid,
}

impl Kind {
    fn duration(self) -> u64 {
        (match self {
            Self::Trial => 7,
            Self::Paid => 30,
        }) * SECONDS_PER_DAY
    }

    fn renewal_window(self) -> u64 {
        (match self {
            Self::Trial => 2,
            Self::Paid => 7,
        }) * SECONDS_PER_DAY
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    alg: String,
    typ: String,
    kid: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Grant {
    v: u32,
    iss: String,
    aud: String,
    sub: Id,
    device: Id,
    cnf: String,
    kind: Kind,
    trial_end: Option<u64>,
    iat: u64,
    exp: u64,
}

fn digest(bytes: &[u8]) -> String {
    BASE64.encode(Sha256::digest(bytes))
}

fn decoded<const N: usize>(value: &str) -> Option<[u8; N]> {
    BASE64.decode(value).ok()?.try_into().ok()
}

fn verify(token: &str, cfg: &Config, device: &SigningKey) -> Option<Grant> {
    if token.len() > TOKEN_LIMIT {
        return None;
    }
    let (signed, signature) = token.rsplit_once('.')?;
    let (header, payload) = signed.split_once('.')?;
    let header: Header = serde_json::from_slice(&BASE64.decode(header).ok()?).ok()?;
    if header.alg != "Ed25519" || header.typ != "raqsh-grant+jwt" {
        return None;
    }
    let key = cfg
        .keys
        .iter()
        .filter_map(|key| decoded::<32>(key))
        .find(|key| digest(key) == header.kid)?;
    let key = VerifyingKey::from_bytes(&key).ok()?;
    key.verify_strict(
        signed.as_bytes(),
        &Signature::from_bytes(&decoded::<64>(signature)?),
    )
    .ok()?;
    let grant: Grant = serde_json::from_slice(&BASE64.decode(payload).ok()?).ok()?;
    if grant.v != 2 || grant.iss != cfg.origin || grant.aud != AUDIENCE
        || grant.sub.is_nil() || grant.device.is_nil() || grant.cnf != digest(device.verifying_key().as_bytes())
        || grant.exp <= grant.iat || grant.exp - grant.iat > grant.kind.duration()
        || grant.exp > 4_102_444_800 // Keep timestamps representable through 2099.
        || match (grant.kind, grant.trial_end) {
            (Kind::Trial, Some(end)) => end < grant.exp || end > 4_102_444_800,
            (Kind::Paid, None) => false,
            _ => true,
        }
    {
        return None;
    }
    Some(grant)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cached {
    token: String,
    observed: u64,
}

struct Lease {
    grant: Grant,
    cached: Cached,
    persisted: u64,
    anchor: (u64, Instant),
    clock_error: bool,
}

impl Lease {
    fn new(grant: Grant, mut cached: Cached) -> Self {
        cached.observed = cached.observed.max(grant.iat);
        let observed = cached.observed;
        Self {
            grant,
            cached,
            persisted: observed,
            anchor: (observed, Instant::now()),
            clock_error: false,
        }
    }

    fn persist(&self, path: &Path) -> Reply<()> {
        let bytes =
            serde_json::to_vec(&self.cached).map_err(|_| "Could not encode the licence grant.")?;
        write_local_file(path, &bytes).map_err(|_| "Could not save the licence grant.".into())
    }

    fn status(&mut self, path: &Path) -> Reply<LicenseStatus> {
        let wall = unix_seconds()?;
        if wall.saturating_add(CLOCK_TOLERANCE) < self.cached.observed {
            self.clock_error = true;
        }
        if self.clock_error {
            return Err(
                "The computer clock moved backward. Correct the clock and renew your licence."
                    .into(),
            );
        }
        let monotonic = self
            .anchor
            .0
            .saturating_add(self.anchor.1.elapsed().as_secs());
        if wall > monotonic {
            self.anchor = (wall, Instant::now());
        }
        let now = wall.max(monotonic).max(self.cached.observed);
        self.cached.observed = now;
        let remaining = self.grant.exp.saturating_sub(now);
        if self.persisted < self.grant.exp
            && (remaining == 0 || now / 3600 != self.persisted / 3600)
        {
            self.persist(path)?;
            self.persisted = now;
        }
        if remaining == 0 {
            return Ok(LicenseStatus::ActivationRequired);
        }
        let window = self.grant.kind.renewal_window();
        let renew = remaining <= window
            && !self
                .grant
                .trial_end
                .is_some_and(|end| end == self.grant.exp);
        let refresh_after_seconds = if remaining > window {
            remaining - window
        } else {
            remaining.min(3600)
        };
        Ok(LicenseStatus::Managed {
            kind: self.grant.kind,
            expires_at: self.grant.exp,
            trial_end: self.grant.trial_end,
            renew,
            refresh_after_seconds,
        })
    }
}

pub(crate) struct State {
    library: PathBuf,
    key: Option<SigningKey>,
    lease: Option<Lease>,
    error: Option<String>,
}

impl State {
    pub(crate) fn open(library: &Path) -> Self {
        let mut state = Self {
            library: library.to_owned(),
            key: None,
            lease: None,
            error: None,
        };
        if let Err(error) = state.restore() {
            state.error = Some(error);
        }
        state
    }

    fn restore(&mut self) -> Reply<()> {
        let Some(json) = read_bounded(&self.library.join(CACHE), TOKEN_LIMIT + 128)
            .map_err(|_| "Could not read the stored licence grant.")?
        else {
            return Ok(());
        };
        let cfg = config()?;
        let cached: Cached = serde_json::from_str(&json)
            .map_err(|_| "The licence cache is damaged. Activate again.")?;
        let key = self
            .key(&cfg, false)?
            .ok_or("The installation key is unavailable. Activate again.")?;
        let grant = verify(&cached.token, &cfg, &key)
            .ok_or("The stored licence grant could not be verified. Activate again.")?;
        self.lease = Some(Lease::new(grant, cached));
        Ok(())
    }

    fn key(&mut self, cfg: &Config, create: bool) -> Reply<Option<SigningKey>> {
        if self.key.is_none() {
            self.key = device_key::load(&self.library, &digest(cfg.origin.as_bytes()), create)?;
        }
        Ok(self.key.clone())
    }

    pub(crate) fn status(&mut self) -> Reply<LicenseStatus> {
        if let Some(error) = &self.error {
            return Err(error.clone());
        }
        match self.lease.as_mut() {
            Some(lease) => lease.status(&self.library.join(CACHE)),
            None => Ok(LicenseStatus::ActivationRequired),
        }
    }

    fn install(&mut self, token: String) -> Reply<LicenseStatus> {
        let cfg = config()?;
        let key = self
            .key(&cfg, false)?
            .ok_or("The installation key is unavailable.")?;
        let grant = verify(&token, &cfg, &key)
            .ok_or("The returned licence grant could not be verified.")?;
        let now = unix_seconds()?;
        if now.abs_diff(grant.iat) > CLOCK_TOLERANCE || now >= grant.exp {
            return Err(
                "Correct your computer's clock before activating or renewing Raqsh.".into(),
            );
        }
        let lease = Lease::new(
            grant,
            Cached {
                token,
                observed: now,
            },
        );
        lease.persist(&self.library.join(CACHE))?;
        self.lease = Some(lease);
        self.error = None;
        self.status()
    }

    fn invalidate(&mut self) -> Reply<()> {
        self.lease = None;
        self.error = None;
        match fs::remove_file(self.library.join(CACHE)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("Could not remove the revoked licence from this device.".into()),
        }
    }
}

#[derive(Default)]
pub(crate) struct Network {
    client: OnceLock<reqwest::Client>,
    pairing: Mutex<Option<Pairing>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pairing {
    id: String,
    code: String,
    expires_at: u64,
    url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ApprovalCode {
    code: String,
    expires_at: u64,
}

#[derive(Deserialize)]
struct GrantReply {
    grant: String,
}

#[derive(Deserialize)]
struct Challenge {
    nonce: String,
}

struct RemoteError {
    message: String,
    inactive: bool,
}

impl Network {
    async fn post<T: DeserializeOwned>(
        &self,
        cfg: &Config,
        path: &str,
        body: serde_json::Value,
    ) -> Result<Option<T>, RemoteError> {
        let offline = || RemoteError {
            message: "Could not reach the Raqsh licence service. Try again when online.".into(),
            inactive: false,
        };
        if self.client.get().is_none() {
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(4))
                .timeout(Duration::from_secs(10))
                .build()
                .map_err(|_| offline())?;
            let _ = self.client.set(client);
        }
        let mut response = self
            .client
            .get()
            .ok_or_else(offline)?
            .post(format!("{}{path}", cfg.origin))
            .json(&body)
            .send()
            .await
            .map_err(|_| offline())?;
        let status = response.status();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| offline())? {
            if bytes.len() + chunk.len() > TOKEN_LIMIT + 512 {
                return Err(offline());
            }
            bytes.extend_from_slice(&chunk);
        }
        if status.as_u16() == 202 {
            return Ok(None);
        }
        if !status.is_success() {
            let error: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
            let code = error
                .get("code")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let message = error
                .get("message")
                .and_then(serde_json::Value::as_str)
                .filter(|message| message.len() <= 240 && !message.chars().any(char::is_control))
                .unwrap_or("The licence service could not complete the request.");
            return Err(RemoteError {
                message: message.into(),
                inactive: code == "installation_inactive",
            });
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| offline())
    }
}

fn proof(key: &SigningKey, origin: &str, purpose: &str, id: &str, nonce: &str) -> String {
    let message = format!("Raqsh licence proof v1\n{origin}\n{purpose}\n{id}\n{nonce}");
    BASE64.encode(key.sign(message.as_bytes()).to_bytes())
}

#[tauri::command]
pub async fn begin_managed_licence(
    state: TauriState<'_, Desktop>,
    network: TauriState<'_, Network>,
) -> Reply<ApprovalCode> {
    let cfg = config()?;
    let mut pending = network.pairing.lock().await;
    let key = state
        .licence(|licensing| {
            licensing
                .managed()?
                .key(&config()?, true)?
                .ok_or("Could not create an installation key.".into())
        })
        .await?;
    let pairing: Pairing = network
        .post(
            &cfg,
            "/v1/pairings",
            serde_json::json!({ "key": BASE64.encode(key.verifying_key().as_bytes()) }),
        )
        .await
        .map_err(|error| error.message)?
        .ok_or("The licence service returned no activation request.")?;
    if decoded::<32>(&pairing.id).is_none()
        || pairing.url != format!("{}/activate?id={}", cfg.origin, pairing.id)
        || pairing.code != digest(pairing.id.as_bytes())[..8]
        || pairing.expires_at <= unix_seconds()?
    {
        return Err("The licence service returned an invalid activation link.".into());
    }
    open_web_link(pairing.url.clone()).await?;
    let approval = ApprovalCode {
        code: pairing.code.clone(),
        expires_at: pairing.expires_at,
    };
    *pending = Some(pairing);
    Ok(approval)
}

#[tauri::command]
pub async fn complete_managed_licence(
    state: TauriState<'_, Desktop>,
    network: TauriState<'_, Network>,
) -> Reply<Option<LicenseStatus>> {
    let cfg = config()?;
    let mut pending = network.pairing.lock().await;
    let pairing = pending.as_ref().ok_or("Start licence activation first.")?;
    if pairing.expires_at <= unix_seconds()? {
        *pending = None;
        return Err("The activation request expired. Start again.".into());
    }
    let key = state
        .licence(|licensing| {
            licensing
                .managed()?
                .key(&config()?, false)?
                .ok_or("The installation key is unavailable.".into())
        })
        .await?;
    let response: Option<GrantReply> = network.post(&cfg, "/v1/pairings/complete", serde_json::json!({
        "id": pairing.id, "proof": proof(&key, &cfg.origin, "activate", &pairing.id, &pairing.id)
    })).await.map_err(|error| error.message)?;
    let Some(response) = response else {
        return Ok(None);
    };
    let status = state
        .licence(move |licensing| licensing.managed()?.install(response.grant))
        .await?;
    *pending = None;
    Ok(Some(status))
}

#[tauri::command]
pub async fn renew_managed_licence(
    state: TauriState<'_, Desktop>,
    network: TauriState<'_, Network>,
    if_registered: Option<bool>,
) -> Reply<LicenseStatus> {
    let cfg = config()?;
    let _pending = network.pairing.lock().await;
    let registered = state
        .licence(move |licensing| {
            let managed = licensing.managed()?;
            let Some(lease) = managed.lease.as_ref() else {
                return if if_registered == Some(true) {
                    Ok(None)
                } else {
                    Err("Activate this installation first.".into())
                };
            };
            let device = lease.grant.device.to_string();
            let key = managed
                .key(&config()?, false)?
                .ok_or("The installation key is unavailable.")?;
            Ok(Some((device, key)))
        })
        .await?;
    let Some((device, key)) = registered else {
        return Ok(LicenseStatus::ActivationRequired);
    };
    let result = async {
        let challenge: Challenge = network
            .post(
                &cfg,
                "/v1/challenges",
                serde_json::json!({ "device": device }),
            )
            .await?
            .ok_or_else(|| RemoteError {
                message: "Missing licence renewal challenge.".into(),
                inactive: false,
            })?;
        if decoded::<32>(&challenge.nonce).is_none() {
            return Err(RemoteError {
                message: "Invalid licence renewal challenge.".into(),
                inactive: false,
            });
        }
        network
            .post::<GrantReply>(
                &cfg,
                "/v1/renew",
                serde_json::json!({ "device": device, "nonce": challenge.nonce,
            "proof": proof(&key, &cfg.origin, "renew", &device, &challenge.nonce) }),
            )
            .await
    }
    .await;
    match result {
        Ok(Some(reply)) => {
            state
                .licence(move |licensing| licensing.managed()?.install(reply.grant))
                .await
        }
        Ok(None) => Err("Missing renewed licence grant.".into()),
        Err(error) if error.inactive => {
            state
                .licence(|licensing| {
                    licensing.managed()?.invalidate()?;
                    Ok(LicenseStatus::ActivationRequired)
                })
                .await
        }
        Err(error) => Err(error.message),
    }
}

#[tauri::command]
pub async fn open_licence_account() -> Reply<()> {
    open_web_link(format!("{}/account", config()?.origin)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn verifies_signature_installation_and_maximum_grant_lifetime() {
        let issuer = SigningKey::from_bytes(&[7; 32]);
        let installation = SigningKey::from_bytes(&[8; 32]);
        let other = SigningKey::from_bytes(&[9; 32]);
        let raw = issuer.verifying_key().to_bytes();
        let origin = "https://licence.example.test";
        let cfg = Config {
            origin: origin.into(),
            keys: vec![BASE64.encode(raw)],
        };
        let head = BASE64.encode(
            json!({ "alg": "Ed25519", "typ": "raqsh-grant+jwt", "kid": digest(&raw) }).to_string(),
        );
        let payload = |exp| {
            json!({ "v": 2, "iss": origin, "aud": AUDIENCE, "sub": Id::new_v4(), "device": Id::new_v4(),
            "cnf": digest(installation.verifying_key().as_bytes()), "kind": "paid", "trialEnd": null, "iat": 1, "exp": exp })
        };
        let issue = |payload: serde_json::Value| {
            let body = format!("{head}.{}", BASE64.encode(payload.to_string()));
            format!(
                "{body}.{}",
                BASE64.encode(issuer.sign(body.as_bytes()).to_bytes())
            )
        };
        let token = issue(payload(1 + 30 * SECONDS_PER_DAY));
        assert!(verify(&token, &cfg, &installation).is_some());
        assert!(verify(&token, &cfg, &other).is_none());
        assert!(
            verify(
                &issue(payload(2 + 30 * SECONDS_PER_DAY)),
                &cfg,
                &installation
            )
            .is_none()
        );
        let mut tampered = token.clone();
        let last = if token.ends_with('A') { 'Q' } else { 'A' };
        tampered.replace_range(token.len() - 1.., &last.to_string());
        assert!(verify(&tampered, &cfg, &installation).is_none());

        let mut trial = payload(1 + 7 * SECONDS_PER_DAY);
        trial["kind"] = json!("trial");
        trial["trialEnd"] = json!(1 + 40 * SECONDS_PER_DAY);
        assert!(verify(&issue(trial.clone()), &cfg, &installation).is_some());
        trial["exp"] = json!(2 + 7 * SECONDS_PER_DAY);
        assert!(verify(&issue(trial), &cfg, &installation).is_none());
    }
}
