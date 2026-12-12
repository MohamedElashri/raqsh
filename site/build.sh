#!/bin/sh
set -eu

cd -- "$(dirname -- "$0")/.."
nida check site
nida build site "$@"
if [ -n "${RAQSH_SITE_RELEASE_TAG:-}" ]; then
    case "$RAQSH_SITE_RELEASE_TAG" in *[!v.0-9]*) exit 1 ;; esac
    printf '%s\n' "$RAQSH_SITE_RELEASE_TAG" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$'
    html=site/public/index.html
    rendered=$(mktemp)
    trap 'rm -f "$rendered"' EXIT
    sed -e "s|github.com/MohamedElashri/raqsh/releases/latest/download/|github.com/MohamedElashri/raqsh/releases/download/$RAQSH_SITE_RELEASE_TAG/|g" \
        -e "s|github.com/MohamedElashri/raqsh/releases/latest\"|github.com/MohamedElashri/raqsh/releases/tag/$RAQSH_SITE_RELEASE_TAG\"|g" \
        "$html" > "$rendered"
    install -m 644 "$rendered" "$html"
fi
