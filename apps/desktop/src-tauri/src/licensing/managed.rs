use super::{LicenseStatus, SECONDS_PER_DAY, read_bounded, unix_seconds};
use crate::commands::{Desktop, Reply, open_web_link, write_local_file};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as BASE64};
use board_domain::Id;
use ed25519_dalek::{Signature, VerifyingKey};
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
const AUDIENCE: &str = "raqsh.desktop.v3";
const LEGACY_AUDIENCE: &str = "raqsh.desktop.v2";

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
    #[serde(rename = "trial_ended")]
    TrialEnded,
    Offline,
}

impl Kind {
    fn duration(self) -> u64 {
        (match self {
            Self::Trial => 7,
            Self::Paid => 30,
            Self::TrialEnded | Self::Offline => 0,
        }) * SECONDS_PER_DAY
    }

    fn renewal_window(self) -> u64 {
        (match self {
            Self::Trial => 2,
            Self::Paid => 7,
            Self::TrialEnded | Self::Offline => 0,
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
    #[serde(rename = "device")]
    legacy_device: Option<Id>,
    #[serde(rename = "cnf")]
    legacy_binding: Option<String>,
    kind: Kind,
    trial_end: Option<u64>,
    iat: u64,
    exp: Option<u64>,
}

fn digest(bytes: &[u8]) -> String {
    BASE64.encode(Sha256::digest(bytes))
}

fn decoded<const N: usize>(value: &str) -> Option<[u8; N]> {
    BASE64.decode(value).ok()?.try_into().ok()
}

fn verify(token: &str, cfg: &Config) -> Option<Grant> {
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
    let supported = match grant.v {
        3 => {
            grant.aud == AUDIENCE && grant.legacy_device.is_none() && grant.legacy_binding.is_none()
        }
        // Keep verified grants from the earlier managed prototype until their original expiry.
        2 => {
            grant.aud == LEGACY_AUDIENCE
                && grant.legacy_device.is_some_and(|id| !id.is_nil())
                && grant
                    .legacy_binding
                    .as_deref()
                    .is_some_and(|value| decoded::<32>(value).is_some())
        }
        _ => false,
    };
    const MAX_DATE: u64 = 4_102_444_800;
    let valid_period = match (grant.kind, grant.exp, grant.trial_end) {
        (Kind::Paid, Some(exp), None) => {
            exp > grant.iat && exp - grant.iat <= Kind::Paid.duration() && exp <= MAX_DATE
        }
        (Kind::Trial, Some(exp), Some(end)) => {
            exp > grant.iat
                && exp - grant.iat <= Kind::Trial.duration()
                && exp <= end
                && end <= MAX_DATE
        }
        (Kind::TrialEnded, None, Some(end)) => grant.v == 3 && end <= grant.iat,
        (Kind::Offline, None, None) => grant.v == 3,
        _ => false,
    };
    if !supported
        || !valid_period
        || grant.iss != cfg.origin
        || grant.sub.is_nil()
        || grant.iat > MAX_DATE
    {
        return None;
    }
    Some(grant)
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cached {
    token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    renewal: Option<String>,
    observed: u64,
}

fn matches_account(renewal: &str, owner: Id) -> bool {
    renewal
        .split_once('.')
        .is_some_and(|(id, proof)| id == owner.to_string() && decoded::<32>(proof).is_some())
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
        let can_renew = self.cached.renewal.is_some();
        let Some(exp) = self.grant.exp else {
            return match self.grant.kind {
                Kind::Offline => Ok(LicenseStatus::OfflineLicensed),
                Kind::TrialEnded => Ok(LicenseStatus::ManagedExpired {
                    kind: Kind::Trial,
                    trial_end: self.grant.trial_end,
                    can_renew,
                }),
                _ => Err("Invalid licence period.".into()),
            };
        };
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
        let remaining = exp.saturating_sub(now);
        if self.persisted < exp && (remaining == 0 || now / 3600 != self.persisted / 3600) {
            self.persist(path)?;
            self.persisted = now;
        }
        if remaining == 0 {
            return Ok(LicenseStatus::ManagedExpired {
                kind: self.grant.kind,
                trial_end: self.grant.trial_end,
                can_renew,
            });
        }
        let window = self.grant.kind.renewal_window();
        let renew =
            can_renew && remaining <= window && !self.grant.trial_end.is_some_and(|end| end == exp);
        let refresh_after_seconds = if remaining > window {
            remaining - window
        } else {
            remaining.min(3600)
        };
        Ok(LicenseStatus::Managed {
            kind: self.grant.kind,
            expires_at: exp,
            trial_end: self.grant.trial_end,
            renew,
            can_renew,
            refresh_after_seconds,
        })
    }
}

pub(crate) struct State {
    library: PathBuf,
    lease: Option<Lease>,
    error: Option<String>,
}

impl State {
    pub(crate) fn open(library: &Path) -> Self {
        let mut state = Self {
            library: library.to_owned(),
            lease: None,
            error: None,
        };
        if let Err(error) = state.restore() {
            state.error = Some(error);
        }
        state
    }

    fn restore(&mut self) -> Reply<()> {
        let Some(json) = read_bounded(&self.library.join(CACHE), TOKEN_LIMIT + 256)
            .map_err(|_| "Could not read the stored licence grant.")?
        else {
            return Ok(());
        };
        let cfg = config()?;
        let cached: Cached = serde_json::from_str(&json)
            .map_err(|_| "The licence cache is damaged. Sign in again.")?;
        let grant = verify(&cached.token, &cfg)
            .ok_or("The stored licence grant could not be verified. Sign in again.")?;
        if cached
            .renewal
            .as_ref()
            .is_some_and(|renewal| !matches_account(renewal, grant.sub))
        {
            return Err("The stored licence account could not be verified. Sign in again.".into());
        }
        self.lease = Some(Lease::new(grant, cached));
        Ok(())
    }

    pub(crate) fn status(&mut self) -> Reply<LicenseStatus> {
        if let Some(error) = &self.error {
            return Err(error.clone());
        }
        match self.lease.as_mut() {
            Some(lease) => lease.status(&self.library.join(CACHE)),
            None => Ok(LicenseStatus::SignInRequired),
        }
    }

    fn install(&mut self, token: String, renewal: String) -> Reply<LicenseStatus> {
        let cfg = config()?;
        let grant = verify(&token, &cfg)
            .filter(|grant| {
                grant.v == 3 && grant.kind != Kind::Offline && matches_account(&renewal, grant.sub)
            })
            .ok_or("The returned licence could not be verified for this account.")?;
        let now = unix_seconds()?;
        if now.abs_diff(grant.iat) > CLOCK_TOLERANCE || grant.exp.is_some_and(|exp| now >= exp) {
            return Err(
                "Correct your computer's clock before signing in or renewing Raqsh.".into(),
            );
        }
        self.save(
            grant,
            Cached {
                token,
                renewal: Some(renewal),
                observed: now,
            },
        )
    }

    fn install_offline(&mut self, token: String) -> Reply<LicenseStatus> {
        let cfg = config()?;
        let token = token.trim().to_owned();
        let grant = verify(&token, &cfg)
            .filter(|grant| grant.kind == Kind::Offline)
            .ok_or("This is not a valid Raqsh offline licence.")?;
        let observed = grant.iat;
        self.save(
            grant,
            Cached {
                token,
                renewal: None,
                observed,
            },
        )
    }

    fn save(&mut self, grant: Grant, cached: Cached) -> Reply<LicenseStatus> {
        let lease = Lease::new(grant, cached);
        lease.persist(&self.library.join(CACHE))?;
        self.lease = Some(lease);
        self.error = None;
        self.status()
    }

    fn invalidate(&mut self) -> Reply<LicenseStatus> {
        match fs::remove_file(self.library.join(CACHE)) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err("Could not remove the saved licence from this app.".into()),
        }
        self.lease = None;
        self.error = None;
        Ok(LicenseStatus::SignInRequired)
    }
}

#[derive(Default)]
pub(crate) struct Network {
    client: OnceLock<reqwest::Client>,
    sign_in: Mutex<Option<PendingSignIn>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SignInReply {
    id: String,
    code: String,
    expires_at: u64,
    url: String,
}

struct PendingSignIn {
    flow: SignInReply,
    secret: String,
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
struct SignInGrant {
    grant: String,
    renewal: String,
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
                inactive: code == "account_sign_in_required",
            });
        }
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| offline())
    }
}

#[tauri::command]
pub async fn begin_managed_licence(network: TauriState<'_, Network>) -> Reply<ApprovalCode> {
    let cfg = config()?;
    let mut pending = network.sign_in.lock().await;
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Could not start licence sign-in.")?;
    let secret = BASE64.encode(bytes);
    let flow: SignInReply = network
        .post(
            &cfg,
            "/v1/sign-ins",
            serde_json::json!({ "secretHash": digest(secret.as_bytes()) }),
        )
        .await
        .map_err(|error| error.message)?
        .ok_or("The licence service returned no sign-in request.")?;
    if decoded::<32>(&flow.id).is_none()
        || flow.url != format!("{}/desktop/sign-in?id={}", cfg.origin, flow.id)
        || flow.code != digest(flow.id.as_bytes())[..8]
        || flow.expires_at <= unix_seconds()?
    {
        return Err("The licence service returned an invalid sign-in link.".into());
    }
    open_web_link(flow.url.clone()).await?;
    let approval = ApprovalCode {
        code: flow.code.clone(),
        expires_at: flow.expires_at,
    };
    *pending = Some(PendingSignIn { flow, secret });
    Ok(approval)
}

#[tauri::command]
pub async fn complete_managed_licence(
    state: TauriState<'_, Desktop>,
    network: TauriState<'_, Network>,
) -> Reply<Option<LicenseStatus>> {
    let cfg = config()?;
    let mut pending = network.sign_in.lock().await;
    let sign_in = pending.as_ref().ok_or("Start licence sign-in first.")?;
    if sign_in.flow.expires_at <= unix_seconds()? {
        *pending = None;
        return Err("The sign-in request expired. Start again.".into());
    }
    let response: Option<SignInGrant> = network
        .post(
            &cfg,
            "/v1/sign-ins/complete",
            serde_json::json!({ "id": sign_in.flow.id, "secret": sign_in.secret }),
        )
        .await
        .map_err(|error| error.message)?;
    let Some(response) = response else {
        return Ok(None);
    };
    let status = state
        .licence(move |licensing| {
            licensing
                .managed()?
                .install(response.grant, response.renewal)
        })
        .await?;
    *pending = None;
    Ok(Some(status))
}

#[tauri::command]
pub async fn renew_managed_licence(
    state: TauriState<'_, Desktop>,
    network: TauriState<'_, Network>,
    if_signed_in: Option<bool>,
) -> Reply<LicenseStatus> {
    let cfg = config()?;
    let _pending = network.sign_in.lock().await;
    let renewal = state
        .licence(|licensing| {
            Ok(licensing
                .managed()?
                .lease
                .as_ref()
                .and_then(|lease| lease.cached.renewal.clone()))
        })
        .await?;
    let Some(renewal) = renewal else {
        return if if_signed_in == Some(true) {
            state
                .licence(|licensing| licensing.managed()?.status())
                .await
        } else {
            Err("Sign in to your Raqsh account to renew.".into())
        };
    };
    match network
        .post::<GrantReply>(&cfg, "/v1/renew", serde_json::json!({ "renewal": renewal }))
        .await
    {
        Ok(Some(reply)) => {
            state
                .licence(move |licensing| licensing.managed()?.install(reply.grant, renewal))
                .await
        }
        Ok(None) => Err("Missing renewed licence grant.".into()),
        Err(error) if error.inactive => {
            state
                .licence(|licensing| licensing.managed()?.invalidate())
                .await
        }
        Err(error) => Err(error.message),
    }
}

#[tauri::command]
pub async fn sign_out_managed_licence(
    state: TauriState<'_, Desktop>,
    network: TauriState<'_, Network>,
) -> Reply<LicenseStatus> {
    config()?;
    let mut pending = network.sign_in.lock().await;
    *pending = None;
    state
        .licence(|licensing| licensing.managed()?.invalidate())
        .await
}

#[tauri::command]
pub async fn install_managed_offline_licence(
    state: TauriState<'_, Desktop>,
    network: TauriState<'_, Network>,
    key: String,
) -> Reply<LicenseStatus> {
    let mut pending = network.sign_in.lock().await;
    let status = state
        .licence(move |licensing| licensing.managed()?.install_offline(key))
        .await?;
    *pending = None;
    Ok(status)
}

#[tauri::command]
pub async fn open_licence_account() -> Reply<()> {
    open_web_link(format!("{}/account", config()?.origin)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    #[test]
    fn verifies_personal_grant_signature_and_maximum_lifetime() {
        let issuer = SigningKey::from_bytes(&[7; 32]);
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
            json!({ "v": 3, "iss": origin, "aud": AUDIENCE, "sub": Id::new_v4(),
                "kind": "paid", "trialEnd": null, "iat": 1, "exp": exp })
        };
        let issue = |payload: serde_json::Value| {
            let body = format!("{head}.{}", BASE64.encode(payload.to_string()));
            format!(
                "{body}.{}",
                BASE64.encode(issuer.sign(body.as_bytes()).to_bytes())
            )
        };
        let token = issue(payload(1 + 30 * SECONDS_PER_DAY));
        let grant = verify(&token, &cfg).unwrap();
        let credential = format!("{}.:", grant.sub);
        assert!(!matches_account(&credential, grant.sub));
        let credential = format!("{}.{}", grant.sub, BASE64.encode([8; 32]));
        assert!(matches_account(&credential, grant.sub));
        assert!(!matches_account(&credential, Id::new_v4()));
        assert!(verify(&issue(payload(2 + 30 * SECONDS_PER_DAY)), &cfg).is_none());
        let mut tampered = token.clone();
        let last = if token.ends_with('A') { 'Q' } else { 'A' };
        tampered.replace_range(token.len() - 1.., &last.to_string());
        assert!(verify(&tampered, &cfg).is_none());

        let mut offline = payload(2);
        offline["kind"] = json!("offline");
        offline["exp"] = json!(null);
        let token = issue(offline.clone());
        let signed = verify(&token, &cfg).unwrap();
        let cache = Cached {
            token,
            renewal: None,
            observed: signed.iat,
        };
        assert_eq!(
            Lease::new(signed, cache)
                .status(Path::new("unused"))
                .unwrap(),
            LicenseStatus::OfflineLicensed
        );
        offline["kind"] = json!("paid");
        assert!(verify(&issue(offline), &cfg).is_none());
        let mut ended = payload(2);
        ended["kind"] = json!("trial_ended");
        ended["trialEnd"] = json!(1);
        ended["exp"] = json!(null);
        let token = issue(ended.clone());
        let signed = verify(&token, &cfg).unwrap();
        let cache = Cached {
            token,
            renewal: Some("example".into()),
            observed: signed.iat,
        };
        assert_eq!(
            Lease::new(signed, cache)
                .status(Path::new("unused"))
                .unwrap(),
            LicenseStatus::ManagedExpired {
                kind: Kind::Trial,
                trial_end: Some(1),
                can_renew: true
            }
        );
        ended["trialEnd"] = json!(2);
        assert!(verify(&issue(ended), &cfg).is_none());

        let mut legacy = payload(1 + 30 * SECONDS_PER_DAY);
        legacy["v"] = json!(2);
        legacy["aud"] = json!(LEGACY_AUDIENCE);
        legacy["device"] = json!(Id::new_v4());
        legacy["cnf"] = json!(BASE64.encode([8; 32]));
        assert_eq!(verify(&issue(legacy), &cfg).unwrap().v, 2);

        let mut trial = payload(1 + 7 * SECONDS_PER_DAY);
        trial["kind"] = json!("trial");
        trial["trialEnd"] = json!(1 + 28 * SECONDS_PER_DAY);
        assert!(verify(&issue(trial.clone()), &cfg).is_some());
        trial["exp"] = json!(2 + 7 * SECONDS_PER_DAY);
        assert!(verify(&issue(trial), &cfg).is_none());
    }
}
