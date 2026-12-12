#!/bin/sh
set -eu

key=$1
tag=$2
directory=$3
repository=MohamedElashri/raqsh

printf '%s\n' "$tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'
fetch() {
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --max-time 30 --max-filesize 262144 "$1" -o "$2"
}

fetch "https://api.github.com/repos/$repository/releases/tags/$tag" "$directory/release.json"
jq -e --arg tag "$tag" '.tag_name == $tag and .immutable == true and .draft == false and .prerelease == false' "$directory/release.json" >/dev/null
release="https://github.com/$repository/releases/download/$tag"
for asset in SHA256SUMS SHA256SUMS.minisig install.sh install-public-key.txt RELEASE-COMMIT RELEASE-METADATA LICENCE-RELEASE.json latest.json; do
    fetch "$release/$asset" "$directory/$asset"
done
if jq -e 'any(.assets[]; .name == "RAQSH-TRIAL-TERMS.txt")' "$directory/release.json" >/dev/null; then
    fetch "$release/RAQSH-TRIAL-TERMS.txt" "$directory/RAQSH-TRIAL-TERMS.txt"
fi
sh "$(dirname "$0")/verify-release-assets.sh" "$key" "$tag" "$directory" "$directory/release.json"
