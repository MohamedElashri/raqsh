#!/bin/sh
set -eu

key=$1
tag=$2
directory=$3
release=${4:-}

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

manifest="$directory/SHA256SUMS"
minisign -V -q -P "$key" -m "$manifest" -x "$directory/SHA256SUMS.minisig" ||
    fail "Signature verification failed for release $tag."
expected_assets='install.sh install-public-key.txt RELEASE-COMMIT RELEASE-METADATA latest.json raqsh-linux-x86_64.tar.gz raqsh-linux-x86_64.deb raqsh-linux-x86_64.rpm raqsh-macos-universal.zip raqsh-macos-universal.app.tar.gz'
release_assets="$expected_assets SHA256SUMS SHA256SUMS.minisig"
if [ -n "$release" ]; then
    jq -e --arg names "$release_assets" '([.assets[].name] | sort) == ($names | split(" ") | sort)' "$release" >/dev/null ||
        fail "GitHub has an unexpected asset list for $tag."
fi
for asset in $release_assets; do
    case "$asset" in
        SHA256SUMS|SHA256SUMS.minisig)
            actual=$(sha256sum "$directory/$asset")
            expected=${actual%% *} ;;
        *)
            expected=$(awk -v asset="$asset" '$2 == asset && length($1) == 64 && $1 !~ /[^0-9a-f]/ { print $1 }' "$manifest")
            [ "${#expected}" -eq 64 ] || fail "No unique signed digest for $asset in $tag." ;;
    esac
    if [ -f "$directory/$asset" ]; then
        actual=$(sha256sum "$directory/$asset")
        [ "${actual%% *}" = "$expected" ] || fail "Local $asset differs from the signed release $tag."
    elif [ -z "$release" ]; then
        fail "Missing release asset $asset."
    fi
    if [ -n "$release" ]; then
        jq -e --arg tag "$tag" --arg asset "$asset" --arg digest "sha256:$expected" '
            .tag_name == $tag and
            ([.assets[] | select(.name == $asset)] |
                length == 1 and .[0].state == "uploaded" and .[0].size > 0 and .[0].digest == $digest)
        ' "$release" >/dev/null || fail "GitHub asset $asset differs from the signed release $tag."
    fi
done

[ "$(cat "$directory/install-public-key.txt")" = "$key" ] ||
    fail "The installer public key does not match the repository key."
grep -Fxq "release_tag='$tag'" "$directory/install.sh" ||
    fail "The installer does not target $tag."
[ "$(sed -n '1p' "$directory/RELEASE-METADATA")" = "version=${tag#v}" ] ||
    fail "The signed release metadata does not target $tag."
grep -Eq '^[0-9a-f]{40}$' "$directory/RELEASE-COMMIT" || fail "Invalid signed source commit."
root="https://github.com/MohamedElashri/raqsh/releases/download/$tag"
jq -e --arg version "${tag#v}" --arg root "$root" '
    .version == $version and
    .platforms["linux-x86_64-deb"].url == ($root + "/raqsh-linux-x86_64.deb") and
    .platforms["linux-x86_64-rpm"].url == ($root + "/raqsh-linux-x86_64.rpm") and
    .platforms["darwin-aarch64"].url == ($root + "/raqsh-macos-universal.app.tar.gz") and
    .platforms["darwin-x86_64"].url == ($root + "/raqsh-macos-universal.app.tar.gz")
' "$directory/latest.json" >/dev/null || fail "Invalid updater manifest for $tag."
