use crate::commands::{Desktop, Reply, write_local_file};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, State};

const PUBLIC_KEY: &str = include_str!("../generated/license-public-key");
const TRIAL_DAYS: &str = include_str!("../generated/trial-days");
const SECONDS_PER_DAY: u64 = 86_400;
const MAX_KEY_BYTES: usize = 2048;
const LICENCE_FILE: &str = "licence.key";
const TRIAL_FILE: &str = "trial-start";
const INVALID_KEY: &str = "This is not a valid Raqsh licence key.";
const EDIT_LOCKED: &str = "The trial has ended. Install a licence in Settings → About to edit.";

pub(crate) mod managed;

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LicenseStatus {
    Trial {
        days_remaining: u64,
        refresh_after_seconds: u64,
    },
    Expired,
    Licensed,
    OfflineLicensed,
    SignInRequired,
    ManagedExpired {
        kind: managed::Kind,
        trial_end: Option<u64>,
        can_renew: bool,
    },
    Managed {
        kind: managed::Kind,
        expires_at: u64,
        trial_end: Option<u64>,
        renew: bool,
        can_renew: bool,
        refresh_after_seconds: u64,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Grant {
    product: String,
    order: String,
}

fn verify_key(key: &str, public_key: &PublicKey) -> Reply<()> {
    let invalid = || INVALID_KEY.to_owned();
    if key.len() > MAX_KEY_BYTES {
        return Err(invalid());
    }
    let key = key.strip_prefix("RAQSH1.").ok_or_else(invalid)?;
    let (payload, signature) = key.split_once('.').ok_or_else(invalid)?;
    let payload = URL_SAFE_NO_PAD.decode(payload).map_err(|_| invalid())?;
    let signature = URL_SAFE_NO_PAD.decode(signature).map_err(|_| invalid())?;
    let signature = std::str::from_utf8(&signature).map_err(|_| invalid())?;
    let signature = Signature::decode(signature).map_err(|_| invalid())?;
    public_key
        .verify(&payload, &signature, false)
        .map_err(|_| invalid())?;
    let grant: Grant = serde_json::from_slice(&payload).map_err(|_| invalid())?;
    if grant.product != "raqsh.desktop.individual.v1"
        || !(1..=128).contains(&grant.order.len())
        || !grant
            .order
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    {
        return Err(invalid());
    }
    Ok(())
}

fn configured_key() -> Reply<PublicKey> {
    PublicKey::from_base64(PUBLIC_KEY)
        .map_err(|_| "This build does not accept Raqsh licence keys.".into())
}

pub(crate) fn read_bounded(path: &Path, limit: usize) -> io::Result<Option<String>> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut text = String::new();
    file.take(limit as u64 + 1).read_to_string(&mut text)?;
    if text.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "File is too large.",
        ));
    }
    Ok(Some(text))
}

fn unix_seconds() -> Reply<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|_| "Check your computer's clock to see your trial status.".into())
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct TrialRecord {
    started: u64,
    observed: u64,
}

struct TrialClock {
    deadline: u64,
    record: TrialRecord,
    persisted: u64,
    anchor: (u64, Instant),
}

impl TrialClock {
    fn open(path: &Path, now: u64, days: u64) -> Reply<Self> {
        let value = read_bounded(path, 128)
            .map_err(|error| format!("Could not read the trial record. {error}"))?;
        let mut record = match value.as_deref() {
            // Earlier trial builds stored the start timestamp as a plain integer.
            Some(value) => match value.parse::<u64>() {
                Ok(started) => TrialRecord {
                    started,
                    observed: started,
                },
                Err(_) => serde_json::from_str(value)
                    .map_err(|_| "The stored trial record is invalid.")?,
            },
            None => TrialRecord {
                started: now,
                observed: now,
            },
        };
        record.observed = record.observed.max(record.started).max(now);
        let deadline = record
            .started
            .checked_add(days * SECONDS_PER_DAY)
            .ok_or("The stored trial start is invalid.")?;
        let observed = record.observed;
        let clock = Self {
            deadline,
            record,
            persisted: observed,
            anchor: (observed, Instant::now()),
        };
        clock.persist(path)?;
        Ok(clock)
    }

    fn persist(&self, path: &Path) -> Reply<()> {
        let bytes = serde_json::to_vec(&self.record).map_err(|error| error.to_string())?;
        write_local_file(path, &bytes)
            .map_err(|error| format!("Could not save the trial record. {error}"))
    }

    fn status(&mut self, path: &Path, wall: u64) -> Reply<LicenseStatus> {
        let monotonic = self
            .anchor
            .0
            .saturating_add(self.anchor.1.elapsed().as_secs());
        if wall > monotonic {
            self.anchor = (wall, Instant::now());
        }
        let now = wall.max(monotonic).max(self.record.observed);
        self.record.observed = now;
        let remaining = self.deadline.saturating_sub(now);
        // Persist expiry and periodic high-water marks outside the drawing hot path.
        if self.persisted < self.deadline
            && (remaining == 0 || now / SECONDS_PER_DAY != self.persisted / SECONDS_PER_DAY)
        {
            self.persist(path)?;
            self.persisted = now;
        }
        Ok(if remaining == 0 {
            LicenseStatus::Expired
        } else {
            LicenseStatus::Trial {
                days_remaining: remaining.div_ceil(SECONDS_PER_DAY),
                refresh_after_seconds: (remaining - 1) % SECONDS_PER_DAY + 1,
            }
        })
    }
}

enum Access {
    Unrestricted,
    Licensed,
    Trial(TrialClock),
    Unavailable(String),
    Managed(managed::State),
}

pub(crate) struct Licensing {
    access: Access,
    app: AppHandle,
    library: PathBuf,
    trial_path: PathBuf,
    reported_lock: bool,
}

impl Licensing {
    pub(crate) fn open(library: PathBuf, app: AppHandle) -> Self {
        let trial_path = library.join(TRIAL_FILE);
        let access = match include_str!("../generated/edition") {
            "trial" => Self::load(&library, &trial_path).unwrap_or_else(Access::Unavailable),
            "managed" => Access::Managed(managed::State::open(&library)),
            _ => Access::Unrestricted,
        };
        Self {
            access,
            app,
            library,
            trial_path,
            reported_lock: false,
        }
    }

    fn load(library: &Path, trial_path: &Path) -> Reply<Access> {
        let public_key = configured_key()?;
        if let Some(key) = read_bounded(&library.join(LICENCE_FILE), MAX_KEY_BYTES)
            .map_err(|error| format!("Could not read the stored licence. {error}"))?
        {
            verify_key(&key, &public_key).map_err(
                |_| "The stored licence could not be verified. Install your licence key again.",
            )?;
            return Ok(Access::Licensed);
        }
        let days = TRIAL_DAYS
            .parse()
            .map_err(|_| "This build has no trial duration.")?;
        fs::create_dir_all(library).map_err(|error| error.to_string())?;
        Ok(Access::Trial(TrialClock::open(
            trial_path,
            unix_seconds()?,
            days,
        )?))
    }

    fn status(&mut self) -> Reply<LicenseStatus> {
        match &mut self.access {
            Access::Licensed => Ok(LicenseStatus::Licensed),
            Access::Trial(clock) => clock.status(&self.trial_path, unix_seconds()?),
            Access::Unavailable(error) => Err(error.clone()),
            Access::Unrestricted => Err("This build has no trial duration.".into()),
            Access::Managed(state) => state.status(),
        }
    }

    pub(crate) fn check_edit(&mut self) -> Reply<()> {
        if matches!(self.access, Access::Unrestricted | Access::Licensed) {
            return Ok(());
        }
        let result = match self.status() {
            Ok(
                LicenseStatus::Trial { .. }
                | LicenseStatus::Licensed
                | LicenseStatus::OfflineLicensed
                | LicenseStatus::Managed { .. },
            ) => Ok(()),
            Ok(LicenseStatus::Expired) => Err(EDIT_LOCKED.into()),
            Ok(LicenseStatus::SignInRequired | LicenseStatus::ManagedExpired { .. }) => {
                Err("Sign in or renew your licence in Settings → About to edit.".into())
            }
            Err(error) => Err(format!("Editing is locked. {error}")),
        };
        if result.is_err() && !self.reported_lock {
            self.reported_lock = true;
            let _ = self.app.emit_to("main", "licence-edit-blocked", ());
        } else if result.is_ok() {
            self.reported_lock = false;
        }
        result
    }

    fn install(&mut self, key: &str) -> Reply<LicenseStatus> {
        if matches!(self.access, Access::Managed(_)) {
            return Err("Sign in through your Raqsh account or install an offline licence.".into());
        }
        verify_key(key, &configured_key()?)?;
        fs::create_dir_all(&self.library)
            .and_then(|()| write_local_file(&self.library.join(LICENCE_FILE), key.as_bytes()))
            .map_err(|error| format!("Could not save the licence. {error}"))?;
        self.access = Access::Licensed;
        self.reported_lock = false;
        Ok(LicenseStatus::Licensed)
    }

    pub(crate) fn managed(&mut self) -> Reply<&mut managed::State> {
        match &mut self.access {
            Access::Managed(state) => Ok(state),
            _ => Err("This build does not use the licence service.".into()),
        }
    }
}

#[tauri::command]
pub async fn license_status(state: State<'_, Desktop>) -> Reply<LicenseStatus> {
    state.licence(Licensing::status).await
}

#[tauri::command]
pub async fn install_license(state: State<'_, Desktop>, key: String) -> Reply<LicenseStatus> {
    if key.len() > MAX_KEY_BYTES {
        return Err(INVALID_KEY.into());
    }
    state
        .licence(move |licensing| licensing.install(key.trim()))
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_is_persisted_and_clock_rollback_does_not_reopen_the_trial() -> Reply<()> {
        let library =
            std::env::temp_dir().join(format!("raqsh-trial-{}", board_domain::Id::new_v4()));
        fs::create_dir(&library).map_err(|error| error.to_string())?;
        let path = library.join(TRIAL_FILE);
        let start = 1_000_000;
        let deadline = start + 28 * SECONDS_PER_DAY;
        // An existing installation has a plain integer start date.
        fs::write(&path, start.to_string()).map_err(|error| error.to_string())?;
        let mut clock = TrialClock::open(&path, deadline - 1, 28)?;
        assert_eq!(
            clock.status(&path, deadline - 1)?,
            LicenseStatus::Trial {
                days_remaining: 1,
                refresh_after_seconds: 1,
            }
        );
        assert_eq!(clock.status(&path, deadline)?, LicenseStatus::Expired);
        assert_eq!(clock.status(&path, start)?, LicenseStatus::Expired);
        let mut restarted = TrialClock::open(&path, start, 28)?;
        assert_eq!(restarted.status(&path, start)?, LicenseStatus::Expired);
        fs::remove_dir_all(library).map_err(|error| error.to_string())?;
        Ok(())
    }
}
