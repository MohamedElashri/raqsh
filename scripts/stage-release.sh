#!/usr/bin/env bash
set -euo pipefail

mode=$1
repository=$GITHUB_REPOSITORY
tag=$RELEASE_TAG
commit=$RELEASE_COMMIT
key=$(sh scripts/release-key.sh minisign)
files=(install.sh install-public-key.txt RELEASE-COMMIT RELEASE-METADATA LICENCE-RELEASE.json latest.json
    raqsh-linux-x86_64.tar.gz raqsh-linux-x86_64.deb raqsh-linux-x86_64.rpm
    raqsh-macos-universal.zip raqsh-macos-universal.app.tar.gz SHA256SUMS SHA256SUMS.minisig)

version=$(sh scripts/release-version.sh "$tag")
[[ "$commit" =~ ^[0-9a-f]{40}$ ]]
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
release="$scratch/release.json"
verify_tag() {
    local actual
    actual=$(git ls-remote --exit-code "https://github.com/$repository.git" \
        "refs/tags/$tag" "refs/tags/$tag^{}" |
        awk -v ref="refs/tags/$tag" '$2 == ref { tag=$1 } $2 == ref "^{}" { peeled=$1 } END { print peeled ? peeled : tag }')
    test "$actual" = "$commit"
}
verify_tag
gh api --paginate --slurp "repos/$repository/releases?per_page=100" > "$scratch/releases.json"

if [[ "$mode" == draft ]]; then
    assets=$2
    sh scripts/verify-release-assets.sh "$key" "$tag" "$assets"
    test "$(cat "$assets/RELEASE-COMMIT")" = "$commit"
    if jq -e '.edition == "managed"' "$assets/LICENCE-RELEASE.json" >/dev/null; then
        files+=(RAQSH-TRIAL-TERMS.txt)
    fi
    id=$(jq -er --arg tag "$tag" '[.[][] | select(.tag_name == $tag)] |
        if length == 1 and .[0].draft then .[0].id elif length == 0 then "" else error("Tag already has a public release or multiple drafts") end' "$scratch/releases.json")
    if [[ -z "$id" ]]; then
        # Creating through REST yields the numeric ID even before the draft is visible by tag.
        id=$(gh api --method POST "repos/$repository/releases" -f tag_name="$tag" -f target_commitish="$commit" \
            -f name="Raqsh ${tag#v}" -F draft=true -F generate_release_notes=true --jq .id)
    fi
else
    test "$mode" = publish
    assets="$scratch/assets"
    mkdir "$assets"
    # Publishing must advance the stable channel, even if an older release was marked latest.
    published=$(jq -r '.[][] | select(.draft == false and .prerelease == false) | .tag_name' "$scratch/releases.json")
    while IFS= read -r published_tag; do
        if [[ "$published_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
            published_version=${published_tag#v}
        elif ! published_version=$(sh scripts/release-version.sh "$published_tag" 2>/dev/null); then
            continue
        fi
        dpkg --compare-versions "$version" gt "$published_version" || {
            printf '%s\n' "The approved draft must advance the public release version ($published_tag)." >&2
            exit 1
        }
    done <<< "$published"
    id=$(jq -er --arg tag "$tag" '[.[][] | select(.draft and .tag_name == $tag)] |
        if length == 1 then .[0].id else error("Expected one draft release for this tag.") end' "$scratch/releases.json")
fi
[[ "$id" =~ ^[0-9]+$ ]]
gh api "repos/$repository/releases/$id" > "$release"
jq -e --arg tag "$tag" '.draft == true and .prerelease == false and .tag_name == $tag' "$release" >/dev/null

if [[ "$mode" == draft ]]; then
    missing=()
    for asset in "${files[@]}"; do
        digest=$(sha256sum "$assets/$asset")
        status=$(jq -er --arg asset "$asset" --arg digest "sha256:${digest%% *}" '
            [.assets[] | select(.name == $asset)] |
            if length == 0 then "missing"
            elif length == 1 and .[0].digest == $digest and .[0].state == "uploaded" then "present"
            else error("Existing draft asset differs from the signed build: " + $asset) end
        ' "$release")
        if [[ "$status" == missing ]]; then missing+=("$asset"); fi
    done
    if (( ${#missing[@]} )); then
        (cd -- "$assets" && gh release upload "$tag" --repo "$repository" "${missing[@]}")
        gh api "repos/$repository/releases/$id" > "$release"
    fi
else
    if jq -e 'any(.assets[]; .name == "RAQSH-TRIAL-TERMS.txt")' "$release" >/dev/null; then
        files+=(RAQSH-TRIAL-TERMS.txt)
    fi
    for asset in "${files[@]}"; do
        asset_id=$(jq -er --arg asset "$asset" '[.assets[] | select(.name == $asset)] |
            select(length == 1) | .[0] | select(.state == "uploaded" and .size > 0 and .size <= 134217728) | .id' "$release")
        [[ "$asset_id" =~ ^[0-9]+$ ]]
        gh api "repos/$repository/releases/assets/$asset_id" -H 'Accept: application/octet-stream' > "$assets/$asset"
    done
fi
jq -e '.draft == true and .prerelease == false' "$release" >/dev/null
sh scripts/verify-release-assets.sh "$key" "$tag" "$assets" "$release"
test "$(cat "$assets/RELEASE-COMMIT")" = "$commit"

if [[ "$mode" == draft ]]; then
    printf 'Verified draft for %s.\n' "$tag"
    exit 0
fi

verify_tag
gh api --method PATCH "repos/$repository/releases/$id" -F draft=false -f make_latest=true > "$release"
jq -e '.draft == false and .immutable == true' "$release" >/dev/null
verify_tag
sh scripts/verify-release-assets.sh "$key" "$tag" "$assets" "$release"
jq -r .html_url "$release"
