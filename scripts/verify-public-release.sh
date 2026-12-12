#!/bin/sh
set -eu

key=$1
repository=MohamedElashri/raqsh
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

fetch() {
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --max-time 30 --max-filesize 262144 "$1" -o "$2"
}

fetch "https://api.github.com/repos/$repository/releases/latest" "$scratch/release.json"
tag=$(jq -er 'select(.immutable == true and .draft == false and .prerelease == false) |
    .tag_name | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))' "$scratch/release.json") || {
    printf '%s\n' "The latest public release has not met the immutable release requirements." >&2
    exit 1
}
release="https://github.com/$repository/releases/download/$tag"
for asset in SHA256SUMS SHA256SUMS.minisig install.sh install-public-key.txt RELEASE-COMMIT RELEASE-METADATA latest.json; do
    fetch "$release/$asset" "$scratch/$asset"
done
sh "$(dirname "$0")/verify-release-assets.sh" "$key" "$tag" "$scratch" "$scratch/release.json"
printf '%s\n' "$tag"
