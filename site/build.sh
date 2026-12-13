#!/bin/sh
set -eu

cd -- "$(dirname -- "$0")/.."
jq -e 'keys == ["tag"] and (.tag == null or ((.tag | type) == "string" and .tag != ""))' site/data/release.json >/dev/null
tag=$(jq -r '.tag // empty' site/data/release.json)
if [ -z "$tag" ]; then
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
cp "$scratch/release/LICENCE-RELEASE.json" "$scratch/site/data/release.json"
install -m 644 "$scratch/release/install.sh" "$scratch/site/static/install.sh"
nida check "$scratch/site"
nida build "$scratch/site" "$@"
mkdir -p site/public
cp -R "$scratch/site/public/." site/public/
