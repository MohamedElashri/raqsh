use base64::{Engine as _, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use sha2::{Digest, Sha256};
use std::{fmt::Write as _, str};

pub const CHECKSUMS_BYTES: usize = 256 * 1024;
pub const SIGNATURE_BYTES: usize = 16 * 1024;
pub const METADATA_BYTES: usize = 4096;
pub const PACKAGE_BYTES: usize = 128 * 1024 * 1024;

pub struct SignedRelease {
    pub checksums: Vec<u8>,
    pub signature: Vec<u8>,
    pub metadata: Vec<u8>,
}

pub struct Release {
    pub version: Version,
    pub schema: u32,
}

// Packages and updater signatures use YYYY.M.N so version ordering is chronological.
pub fn calendar_version(version: &Version) -> Option<String> {
    let Version {
        major: year,
        minor: month,
        patch: sequence,
        pre,
        build,
    } = version;
    ((1000..=9999).contains(year)
        && (1..=12).contains(month)
        && *sequence <= 99
        && pre.is_empty()
        && build.is_empty())
    .then(|| format!("{month:02}{year:04}{sequence:02}"))
}

pub fn display_version(version: &Version) -> String {
    calendar_version(version).unwrap_or_else(|| version.to_string())
}

impl SignedRelease {
    pub fn verify(&self, key: &str, asset: &str, package: &[u8]) -> Result<Release, String> {
        let public_key = STANDARD
            .decode(key.trim())
            .map_err(|error| error.to_string())?;
        let public_key =
            PublicKey::decode(str::from_utf8(&public_key).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        let signature =
            Signature::decode(str::from_utf8(&self.signature).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        public_key
            .verify(&self.checksums, &signature, false)
            .map_err(|error| format!("The release manifest signature is invalid. {error}"))?;

        let checksums = str::from_utf8(&self.checksums).map_err(|error| error.to_string())?;
        check_digest(checksums, "RELEASE-METADATA", &self.metadata)?;
        check_digest(checksums, asset, package)?;
        let metadata = str::from_utf8(&self.metadata).map_err(|error| error.to_string())?;
        parse(metadata).ok_or_else(|| "The signed release metadata is invalid.".into())
    }
}

fn check_digest(manifest: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    let mut entries = manifest.lines().filter_map(|line| {
        let (digest, file) = line.split_once("  ")?;
        (file == name).then_some(digest)
    });
    let computed = sha256_hex(bytes);
    if entries.next() == Some(computed.as_str()) && entries.next().is_none() {
        Ok(())
    } else {
        Err(format!(
            "The signed release checksum does not match {name}."
        ))
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut computed = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(&mut computed, "{byte:02x}").expect("writing to a string");
    }
    computed
}

fn parse(metadata: &str) -> Option<Release> {
    let mut lines = metadata.lines();
    let version = Version::parse(lines.next()?.strip_prefix("version=")?).ok()?;
    let schema = lines.next()?.strip_prefix("schema=")?.parse::<u32>().ok()?;
    let canonical = format!("version={version}\nschema={schema}\n");
    (metadata == canonical && version.pre.is_empty() && version.build.is_empty())
        .then_some(Release { version, schema })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signed_metadata_has_one_stable_version_and_schema() {
        let release = parse("version=2026.12.1\nschema=4\n").unwrap();
        assert_eq!(release.version, Version::new(2026, 12, 1));
        assert_eq!(release.schema, 4);
        assert!(parse("version=2026.12.1-rc.1\nschema=4\n").is_none());
        assert!(parse("version=2026.12.1\nschema=4\nschema=5\n").is_none());
    }

    #[test]
    fn calendar_versions_display_padded_months_and_order_by_year_first() {
        let legacy = Version::new(0, 2, 3);
        let december = Version::new(2026, 12, 99);
        let january = Version::new(2027, 1, 1);
        assert_eq!(display_version(&legacy), "0.2.3");
        assert_eq!(display_version(&december), "12202699");
        assert_eq!(display_version(&january), "01202701");
        assert!(january > december && december > legacy);
        for invalid in ["2026.0.1", "2026.13.1", "2026.12.100", "2026.12.1+build"] {
            assert!(calendar_version(&Version::parse(invalid).unwrap()).is_none());
        }
    }

    #[test]
    fn checksum_requires_one_matching_entry() {
        let data = b"release data";
        let manifest =
            "528059f3acd97dc0e81b9bfabaa33daa3e148e211c49cc3503df6428585f322a  RELEASE-METADATA\n";
        assert!(check_digest(&manifest, "RELEASE-METADATA", data).is_ok());
        assert!(check_digest(&manifest.repeat(2), "RELEASE-METADATA", data).is_err());
        assert!(check_digest(&manifest, "RELEASE-METADATA", b"changed").is_err());
    }
}
