#!/bin/sh
set -eu

# Convert a public vMMYYYYNN tag into the YYYY.M.N package version.
case "${1:-}" in
    v0[1-9][1-9][0-9][0-9][0-9][0-9][0-9]|v1[0-2][1-9][0-9][0-9][0-9][0-9][0-9])
        printf '%s\n' "$1" | awk '{ printf "%s.%d.%d\n", substr($0,4,4), substr($0,2,2), substr($0,8,2) }' ;;
    *)
        printf '%s\n' 'Expected a vMMYYYYNN release tag (month 01–12, four-digit year, two-digit sequence).' >&2
        exit 1 ;;
esac
