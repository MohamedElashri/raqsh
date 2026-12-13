use crate::release_metadata::{
    CHECKSUMS_BYTES, METADATA_BYTES, PACKAGE_BYTES, SIGNATURE_BYTES, SignedRelease, display_version,
};
use semver::Version;
use std::{
    fs,
    io::{self, Read, Write},
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Command, Stdio},
};
use tauri::utils::{config::BundleType, platform::bundle_type};

const EXECUTABLE: &str = "/usr/bin/raqsh";
const PKEXEC: &str = "/usr/bin/pkexec";
const APT: &str = "/usr/bin/apt-get";
const DPKG_QUERY: &str = "/usr/bin/dpkg-query";
const DPKG_DEB: &str = "/usr/bin/dpkg-deb";
const RPM: &str = "/usr/bin/rpm";
const HELPER: &str = "--install-system-update";
const FIRST_HELPER_VERSION: Version = Version::new(0, 3, 1);

#[derive(Clone, Copy)]
enum Package {
    Deb,
    Rpm,
}

impl Package {
    fn detect() -> Option<Self> {
        match bundle_type() {
            Some(BundleType::Deb) => Some(Self::Deb),
            Some(BundleType::Rpm) => Some(Self::Rpm),
            _ => None,
        }
    }

    fn asset(self) -> &'static str {
        match self {
            Self::Deb => "raqsh-linux-x86_64.deb",
            Self::Rpm => "raqsh-linux-x86_64.rpm",
        }
    }

    fn installed(self) -> io::Result<Version> {
        let mut command = match self {
            Self::Deb => {
                let mut command = system_command(DPKG_QUERY);
                command.args(["-W", "-f=${db:Status-Status}\n${Version}", "raqsh"]);
                command
            }
            Self::Rpm => {
                let mut command = system_command(RPM);
                command.args(["-q", "--qf", "%{VERSION}\n", "raqsh"]);
                command
            }
        };
        let output = query(&mut command)?;
        let version = match self {
            Self::Deb => output.strip_prefix("installed\n").ok_or_else(|| {
                io::Error::other("Raqsh must be installed and configured before updating.")
            })?,
            Self::Rpm => output.trim_end(),
        };
        Version::parse(version).map_err(|_| {
            io::Error::other("The installed Raqsh package has an unsupported version.")
        })
    }

    fn check_file(self, path: &Path, version: &Version) -> io::Result<()> {
        let (mut command, arch) = match self {
            Self::Deb => {
                let mut command = system_command(DPKG_DEB);
                command.args([
                    "--show",
                    "--showformat=${Package}\n${Version}\n${Architecture}",
                ]);
                (command, "amd64")
            }
            Self::Rpm => {
                let mut command = system_command(RPM);
                command.args(["-qp", "--qf", "%{NAME}\n%{VERSION}\n%{ARCH}"]);
                (command, "x86_64")
            }
        };
        let fields = query(command.arg(path))?;
        if fields != format!("raqsh\n{version}\n{arch}") {
            return Err(io::Error::other(
                "The update package identity does not match the signed release.",
            ));
        }
        Ok(())
    }

    fn install(self, path: &Path) -> io::Result<()> {
        let mut command = match self {
            Self::Deb => {
                let mut command = system_command(APT);
                command.env("DEBIAN_FRONTEND", "noninteractive").args([
                    "--assume-yes",
                    "--only-upgrade",
                    "--no-remove",
                    "-o",
                    "APT::Get::allow-Downgrades=false",
                    "-o",
                    "Dpkg::Options::=--refuse-downgrade",
                    "install",
                ]);
                command
            }
            Self::Rpm => {
                let manager = ["/usr/bin/dnf5", "/usr/bin/dnf"]
                    .into_iter()
                    .find(|path| Path::new(path).is_file())
                    .ok_or_else(|| io::Error::other("DNF is required to update this package."))?;
                let mut command = system_command(manager);
                command.args(["-y", "upgrade"]);
                command
            }
        };
        let result = command
            .arg(path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?;
        if !result.success() {
            return Err(io::Error::other(
                "The package manager could not complete the upgrade. Check the system package manager and retry.",
            ));
        }
        Ok(())
    }
}

fn system_command(path: &str) -> Command {
    let mut command = Command::new(path);
    command
        .env_clear()
        .env("PATH", "/usr/sbin:/usr/bin:/sbin:/bin")
        .env("LC_ALL", "C")
        .env("HOME", "/root")
        .stdin(Stdio::null());
    command
}

fn query(command: &mut Command) -> io::Result<String> {
    let result = command.output()?;
    if !result.status.success() {
        return Err(io::Error::other(
            "Could not read the Raqsh package version.",
        ));
    }
    String::from_utf8(result.stdout).map_err(io::Error::other)
}

fn require_newer(offered: &Version, installed: &Version) -> io::Result<()> {
    if offered.cmp_precedence(installed).is_gt() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "Raqsh {} is already installed. Check again for a newer update.",
            display_version(installed)
        )))
    }
}

pub fn request(release: &SignedRelease, bytes: &[u8], version: &Version) -> io::Result<()> {
    let package = Package::detect()
        .ok_or_else(|| io::Error::other("System updates require an installed DEB or RPM."))?;
    let installed = package.installed()?;
    require_newer(version, &installed)?;
    if installed < FIRST_HELPER_VERSION {
        return Err(io::Error::other(
            "Update this older installation using the signed release installer.",
        ));
    }

    let mut child = Command::new(PKEXEC).args(["--disable-internal-agent", EXECUTABLE, HELPER])
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn()
        .map_err(|_| io::Error::other("System authorization is unavailable. Use the signed release installer from a terminal."))?;
    let sent = (|| {
        let mut input = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("Could not send the verified update."))?;
        for field in [
            &release.checksums,
            &release.signature,
            &release.metadata,
            bytes,
        ] {
            let size = u32::try_from(field.len()).map_err(io::Error::other)?;
            input.write_all(&size.to_be_bytes())?;
            input.write_all(field)?;
        }
        Ok::<(), io::Error>(())
    })();
    let output = child.wait_with_output()?;
    match output.status.code() {
        Some(126) => Err(io::Error::other(
            "System update authorization was cancelled.",
        )),
        Some(127) => Err(io::Error::other(
            "System authorization was unavailable or denied. Use the signed release installer from a terminal.",
        )),
        _ if !output.status.success() => {
            let message = String::from_utf8_lossy(&output.stderr);
            let message: String = message.trim().chars().take(500).collect();
            Err(io::Error::other(if message.is_empty() {
                "The system update failed.".into()
            } else {
                message
            }))
        }
        _ => sent,
    }
}

fn frame(input: &mut impl Read, limit: usize) -> io::Result<Vec<u8>> {
    let mut size = [0; 4];
    input.read_exact(&mut size)?;
    let size = u32::from_be_bytes(size) as usize;
    if size == 0 || size > limit {
        return Err(io::Error::other(
            "The update input exceeds the allowed size.",
        ));
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes)?;
    Ok(bytes)
}

pub fn install_as_root() -> io::Result<()> {
    if board_ipc::uid() != 0 || std::env::current_exe()? != Path::new(EXECUTABLE) {
        return Err(io::Error::other(
            "System updates run through the installed Raqsh package with administrator authorization.",
        ));
    }
    let package = Package::detect()
        .ok_or_else(|| io::Error::other("System updates require an installed DEB or RPM."))?;
    let key = crate::updates::public_key()
        .ok_or_else(|| io::Error::other("This build has no public update key."))?;
    let mut input = io::stdin().lock();
    let signed = SignedRelease {
        checksums: frame(&mut input, CHECKSUMS_BYTES)?,
        signature: frame(&mut input, SIGNATURE_BYTES)?,
        metadata: frame(&mut input, METADATA_BYTES)?,
    };
    let bytes = frame(&mut input, PACKAGE_BYTES)?;
    drop(input);
    let release = signed
        .verify(&key, package.asset(), &bytes)
        .map_err(io::Error::other)?;
    require_newer(&release.version, &package.installed()?)?;

    let staging = tempfile::Builder::new()
        .prefix("raqsh-system-update-")
        .tempdir_in("/var/tmp")?;
    // The verified artifact is public. Read access lets APT retain its _apt sandbox.
    fs::set_permissions(staging.path(), fs::Permissions::from_mode(0o755))?;
    let staged = staging.path().join(package.asset());
    fs::write(&staged, &bytes)?;
    fs::set_permissions(&staged, fs::Permissions::from_mode(0o644))?;
    package.check_file(&staged, &release.version)?;
    package.install(&staged)?;

    let installed = package.installed()?;
    if installed != release.version {
        return Err(io::Error::other(
            "The package manager did not install the verified update.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_must_be_newer_than_installed_package() {
        let installed = Version::new(0, 4, 0);
        assert!(require_newer(&Version::new(0, 3, 1), &installed).is_err());
        assert!(require_newer(&installed, &installed).is_err());
        assert!(require_newer(&Version::new(0, 4, 1), &installed).is_ok());
    }

    #[test]
    fn helper_checks_lengths_before_reading_input() {
        let mut valid = &b"\x00\x00\x00\x03key"[..];
        assert_eq!(frame(&mut valid, 3).unwrap(), b"key");
        assert!(frame(&mut &b"\x00\x00\x00\x04"[..], 3).is_err());
        assert!(frame(&mut &b"\x00\x00\x00\x03ab"[..], 3).is_err());
    }
}
