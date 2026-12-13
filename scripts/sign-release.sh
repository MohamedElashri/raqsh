#!/usr/bin/env bash
set -euo pipefail

tag=$1
commit=$2
directory=$3
version=$(sh scripts/release-version.sh "$tag")
[[ "$commit" =~ ^[0-9a-f]{40}$ ]]
: "${TAURI_SIGNING_PRIVATE_KEY:?Configure the release-signing environment key}"
: "${RAQSH_UPDATER_PUBLIC_KEY:?Configure the project updater public key}"

packages=(raqsh-linux-x86_64.deb raqsh-linux-x86_64.rpm raqsh-linux-x86_64.tar.gz raqsh-macos-universal.zip raqsh-macos-universal.app.tar.gz)
for asset in "${packages[@]}"; do
    [[ -s "$directory/$asset" && ! -L "$directory/$asset" ]]
done
metadata="$directory/RELEASE-METADATA"
[[ -s "$metadata" && ! -L "$metadata" ]]
[[ "$(wc -l < "$metadata")" -eq 2 ]]
[[ "$(sed -n '1p' "$metadata")" = "version=$version" ]]
[[ "$(sed -n '2p' "$metadata")" =~ ^schema=(0|[1-9][0-9]{0,8})$ ]]

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
printf '%s' "$RAQSH_UPDATER_PUBLIC_KEY" | base64 -d > "$scratch/key.pub"
for asset in raqsh-linux-x86_64.deb raqsh-linux-x86_64.rpm raqsh-macos-universal.app.tar.gz; do
    tauri signer sign --app-version "$version" "$directory/$asset"
    base64 -d "$directory/$asset.sig" > "$scratch/package.minisig"
    minisign -V -q -p "$scratch/key.pub" -m "$directory/$asset" -x "$scratch/package.minisig"
done
node scripts/release-update.mjs "$tag" "$directory"
release_key=$(sed -n '2p' "$scratch/key.pub" | tr -d '\r')
[[ "$release_key" =~ ^RW[A-Za-z0-9+/=]{54}$ ]]
sed -e "s|^release_tag='@RAQSH_INSTALL_RELEASE@'|release_tag='$tag'|" \
    -e "s|^release_version='@RAQSH_INSTALL_VERSION@'|release_version='$version'|" \
    -e "s|@RAQSH_INSTALL_PUBLIC_KEY@|$release_key|g" install.sh > "$directory/install.sh"
printf '%s\n' "$release_key" > "$directory/install-public-key.txt"
printf '%s\n' "$commit" > "$directory/RELEASE-COMMIT"
cd "$directory"
licence=(LICENCE-RELEASE.json)
if jq -e '.edition == "managed"' LICENCE-RELEASE.json >/dev/null; then
    licence+=(RAQSH-TRIAL-TERMS.txt)
fi
sha256sum "${packages[@]}" latest.json install.sh install-public-key.txt RELEASE-COMMIT RELEASE-METADATA "${licence[@]}" > SHA256SUMS
tauri signer sign SHA256SUMS
base64 -d SHA256SUMS.sig > SHA256SUMS.minisig
minisign -V -q -p "$scratch/key.pub" -m SHA256SUMS -x SHA256SUMS.minisig
