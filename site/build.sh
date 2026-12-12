#!/bin/sh
set -eu

cd -- "$(dirname -- "$0")/.."
tag=$(jq -er '.tag | strings | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))' site/data/release.json)
if [ "$tag" = v0.3.0 ]; then
    # The historic PolyForm release predates signed release metadata.
    test "$(jq -cS . site/data/release.json)" = '{"tag":"v0.3.0"}'
    nida check site
    nida build site "$@"
    exit
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/release" "$scratch/site"
key=$(sh scripts/release-key.sh minisign)
sh scripts/verify-public-release.sh "$key" "$tag" "$scratch/release"
cp -R site/config.toml site/content site/data site/static site/templates "$scratch/site/"
jq '. + {installer: true}' "$scratch/release/LICENCE-RELEASE.json" > "$scratch/site/data/release.json"
install -m 644 "$scratch/release/install.sh" "$scratch/site/static/install.sh"
nida check "$scratch/site"
nida build "$scratch/site" "$@"
mkdir -p site/public
cp -R "$scratch/site/public/." site/public/
