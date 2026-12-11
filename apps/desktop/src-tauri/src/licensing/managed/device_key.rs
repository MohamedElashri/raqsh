use crate::commands::Reply;
use ed25519_dalek::SigningKey;
use std::path::Path;
#[cfg(target_os = "linux")]
use {
    super::{BASE64, decoded},
    crate::commands::write_local_file,
    base64::Engine,
};

const SERVICE: &str = "dev.local.raqsh.licensing";

fn fresh() -> Reply<SigningKey> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Could not generate an installation key.")?;
    Ok(SigningKey::from_bytes(&bytes))
}

#[cfg(target_os = "macos")]
pub(super) fn load(_library: &Path, account: &str, create: bool) -> Reply<Option<SigningKey>> {
    use security_framework::passwords::{get_generic_password, set_generic_password};
    match get_generic_password(SERVICE, account) {
        Ok(bytes) => {
            let bytes = bytes
                .try_into()
                .map_err(|_| "The stored installation key is invalid.")?;
            Ok(Some(SigningKey::from_bytes(&bytes)))
        }
        Err(error) if error.code() == -25300 => {
            if !create {
                return Ok(None);
            }
            let key = fresh()?;
            set_generic_password(SERVICE, account, &key.to_bytes())
                .map_err(|_| "Could not save the installation key in Keychain.")?;
            Ok(Some(key))
        }
        Err(_) => Err("Could not read the installation key from Keychain.".into()),
    }
}

#[cfg(target_os = "linux")]
pub(super) fn load(library: &Path, account: &str, create: bool) -> Reply<Option<SigningKey>> {
    use std::{fs, os::unix::fs::PermissionsExt};
    let path = library.join(format!("licence-installation-{account}.key"));
    match fs::symlink_metadata(&path) {
        Ok(info) if info.is_file() && info.permissions().mode() & 0o077 == 0 => {
            let text = crate::licensing::read_bounded(&path, 43)
                .map_err(|_| "Could not read the installation key.")?
                .ok_or("The installation key is missing.")?;
            return Ok(Some(parse(&text)?));
        }
        Ok(_) => return Err("The local installation key must be a private file.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("Could not find the installation key.".into()),
    }
    if std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some() {
        let attributes = ["service", SERVICE, "installation", account];
        let mut args = vec!["lookup"];
        args.extend(attributes);
        if let Some(output) = secret_tool(&args, None)? {
            if output.status.success() {
                let text = std::str::from_utf8(&output.stdout)
                    .map_err(|_| "The stored installation key is invalid.")?;
                return Ok(Some(parse(text.trim_end())?));
            }
            if !output.stderr.is_empty() {
                return Err("Unlock the system keyring and try again.".into());
            }
            if !create {
                return Ok(None);
            }
            let key = fresh()?;
            let mut args = vec!["store", "--label=Raqsh installation key"];
            args.extend(attributes);
            let password = format!("{}\n", BASE64.encode(key.to_bytes()));
            if !secret_tool(&args, Some(&password))?.is_some_and(|output| output.status.success()) {
                return Err("Could not save the installation key in the system keyring.".into());
            }
            return Ok(Some(key));
        }
    }
    if !create {
        return Ok(None);
    }
    let key = fresh()?;
    fs::create_dir_all(library)
        .and_then(|()| write_local_file(&path, BASE64.encode(key.to_bytes()).as_bytes()))
        .map_err(|_| "Could not save the private installation key.")?;
    Ok(Some(key))
}

#[cfg(target_os = "linux")]
fn parse(input: &str) -> Reply<SigningKey> {
    let bytes = decoded::<32>(input).ok_or("The stored installation key is invalid.")?;
    Ok(SigningKey::from_bytes(&bytes))
}

#[cfg(target_os = "linux")]
fn secret_tool(args: &[&str], input: Option<&str>) -> Reply<Option<std::process::Output>> {
    use std::{
        io::Write,
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    let mut command = Command::new("secret-tool");
    command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Could not open the system keyring.".into()),
    };
    let result = (|| {
        if let Some(input) = input {
            child
                .stdin
                .take()
                .ok_or("Could not open the system keyring.")?
                .write_all(input.as_bytes())
                .map_err(|_| "Could not save the installation key in the system keyring.")?;
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while child
            .try_wait()
            .map_err(|_| "Could not contact the system keyring.")?
            .is_none()
        {
            if Instant::now() >= deadline {
                return Err("Unlock the system keyring and try again.");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(())
    })();
    if let Err(error) = result {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error.into());
    }
    child
        .wait_with_output()
        .map(Some)
        .map_err(|_| "Could not read the system keyring.".into())
}
