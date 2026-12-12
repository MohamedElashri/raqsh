#!/bin/sh
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
key=$(cat "$root/site/static/keys/raqsh-minisign.pub")
case "${1:-}" in
    minisign) printf '%s\n' "$key" ;;
    tauri) printf 'untrusted comment: Raqsh release signing key\n%s\n' "$key" | base64 | tr -d '\r\n' ;;
    *) exit 2 ;;
esac
