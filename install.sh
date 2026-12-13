#!/bin/sh
set -eu

release_tag='@RAQSH_INSTALL_RELEASE@'
release_version='@RAQSH_INSTALL_VERSION@'
release=https://github.com/MohamedElashri/raqsh/releases
case "$release_tag" in
    '@RAQSH_INSTALL_RELEASE@') release="$release/latest/download" ;;
    *) release="$release/download/$release_tag" ;;
esac
trusted_key=${RAQSH_INSTALL_PUBLIC_KEY:-'@RAQSH_INSTALL_PUBLIC_KEY@'}

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

usage='Usage: sh install.sh [--user | --system] [--from-directory DIR] [--allow-downgrade]'
mode=user
package_dir=
allow_downgrade=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --user) mode=user ;;
        --system) mode=system ;;
        --allow-downgrade) allow_downgrade=true ;;
        --from-directory)
            [ "$#" -ge 2 ] || fail "$usage"
            package_dir=$(CDPATH='' cd -- "$2" && pwd) || fail "Could not open the release directory."
            shift ;;
        -h|--help) printf '%s\n' "$usage"; exit 0 ;;
        *) fail "$usage" ;;
    esac
    shift
done

case "$trusted_key" in
    RW*[!A-Za-z0-9+/=]*) fail "The trusted Raqsh public key is malformed." ;;
    RW*) [ "${#trusted_key}" = 56 ] || fail "The trusted Raqsh public key is malformed." ;;
    *) fail "Use the installer from the Raqsh website or set RAQSH_INSTALL_PUBLIC_KEY to the published project key." ;;
esac
command -v minisign >/dev/null 2>&1 || fail "Install minisign to verify the signed Raqsh release."

fetch() (
    limit=$3
    deadline=$4
    # Cap writes even when a server omits Content-Length or curl is older.
    ulimit -f "$((limit / 512))" || exit 1
    if [ -n "$package_dir" ]; then
        [ -f "$package_dir/$1" ] && cp -- "$package_dir/$1" "$2" || exit 1
    elif command -v curl >/dev/null 2>&1; then
        curl --proto '=https' --proto-redir '=https' --connect-timeout 10 \
            --max-time "$deadline" --max-filesize "$limit" -fsSL "$release/$1" -o "$2" || exit 1
    elif command -v wget >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then
        timeout "$deadline" wget --https-only --timeout=10 --tries=1 -q "$release/$1" -O "$2" || exit 1
    else
        fail "Install curl, or wget with timeout, then try again."
    fi
    [ "$(wc -c < "$2")" -le "$limit" ]
)

as_root() {
    if [ "$(id -u)" -eq 0 ]; then
        "$@"
    else
        command -v sudo >/dev/null 2>&1 || fail "Installing the Linux package requires sudo."
        sudo "$@"
    fi
}

version_valid() {
    printf '%s\n' "$1" | awk -F . '
        NR == 1 && NF == 3 {
            for (i = 1; i <= 3; i++)
                if ($i !~ /^(0|[1-9][0-9]*)$/ || length($i) > 9) exit 1
            valid = 1
        }
        END { if (!valid || NR != 1) exit 1 }'
}

check_installed_version() {
    downgrade=false
    if ! version_valid "$1"; then
        [ "$allow_downgrade" = true ] || fail "The installed Raqsh version is unknown. Use --allow-downgrade to replace it explicitly."
        return
    fi
    if awk -v installed="$1" -v offered="$new_version" 'BEGIN {
        split(installed, a, "."); split(offered, b, ".");
        for (i = 1; i <= 3; i++) {
            if (a[i]+0 > b[i]+0) exit 0;
            if (a[i]+0 < b[i]+0) exit 1;
        }
        exit 1;
    }'; then
        downgrade=true
        [ "$allow_downgrade" = true ] || fail "Raqsh $1 is installed. Use --allow-downgrade to install the older $new_version release."
    fi
}

check_library_schema() (
    database="$library_data/dev.local.raqsh/library/boards.sqlite3"
    if [ -s "$database-wal" ] || [ -s "$database-journal" ]; then
        fail "The Raqsh library has an active journal. Close Raqsh or reopen and close it to recover the library, then try again."
    fi
    if [ ! -e "$database" ] && [ ! -L "$database" ]; then exit 0; fi
    [ -f "$database" ] && [ -r "$database" ] || fail "Could not read the Raqsh library schema."
    [ -s "$database" ] || exit 0
    magic=$(od -An -v -tx1 -N16 "$database" | tr -d '[:space:]')
    [ "$magic" = 53514c69746520666f726d6174203300 ] || fail "Could not read the Raqsh library schema."
    # SQLite stores the big-endian PRAGMA user_version in bytes 60 through 63.
    schema=$(od -An -v -tu1 -j60 -N4 "$database" | awk '
        NF == 4 { printf "%.0f\n", (($1 * 256 + $2) * 256 + $3) * 256 + $4; valid = 1 }
        END { if (!valid) exit 1 }') || fail "Could not read the Raqsh library schema."
    if ! awk -v schema="$schema" -v supported="$new_schema" 'BEGIN { exit !(schema <= supported) }'; then
        fail "Raqsh $new_version supports library schema $new_schema, but the local library uses schema $schema."
    fi
)

install_linux_user() (
    bundle=$1
    [ -x "$bundle/bin/raqsh" ] && [ -x "$bundle/bin/raqsh-mcp" ] || fail "Extract the complete Raqsh archive first."
    if ! libraries=$(ldd "$bundle/bin/raqsh" 2>&1) || printf '%s\n' "$libraries" | grep -q 'not found'; then
        printf '%s\n' "$libraries" >&2
        fail "Raqsh requires the system GTK 3 and WebKitGTK 4.1 libraries. Ask your administrator to install any missing libraries."
    fi

    opt="$HOME/.local/opt"
    app="$opt/raqsh"
    bin="$HOME/.local/bin"
    applications="$library_data/applications"
    launcher="$applications/raqsh-user.desktop"
    command="$bin/raqsh"
    target="$app/bin/raqsh"

    mkdir -p "$opt" "$bin" "$applications"
    # A stable path keeps existing MCP registrations valid after an upgrade.
    exec 9>>"$opt/.raqsh-install.lock"
    flock -n 9 || fail "Another Raqsh user installation is running."
    if [ -L "$app" ] || { [ -e "$app" ] && [ ! -f "$app/.raqsh-user-install" ]; }; then
        fail "An unmanaged path already exists at $app."
    fi
    if [ -d "$app" ]; then
        check_installed_version "$(cat "$app/.raqsh-user-install")"
    fi
    check_library_schema
    if [ -L "$command" ]; then
        [ "$(readlink "$command")" = "$target" ] || fail "An unrelated command already exists at $command."
    elif [ -e "$command" ]; then
        fail "An unrelated command already exists at $command."
    fi
    if [ -L "$launcher" ] || { [ -e "$launcher" ] && ! grep -Fxq 'X-Raqsh-UserInstall=true' "$launcher"; }; then
        fail "An unmanaged launcher already exists at $launcher."
    fi

    set -- "$bundle/share/applications/"*.desktop
    [ "$#" -eq 1 ] && [ -f "$1" ] || fail "The Raqsh desktop entry is missing."
    desktop_entry=$1
    icon_relative=share/icons/hicolor/128x128/apps/raqsh.png
    [ -f "$bundle/$icon_relative" ] || fail "The Raqsh desktop icon is missing."

    stage=$(mktemp -d "$opt/.raqsh-install.XXXXXXXX")
    launcher_stage=
    added_command=false
    replaced_app=false
    installed=false
    # Invoked by this subshell's EXIT trap.
    # shellcheck disable=SC2329
    cleanup_user_install() {
        if [ "$installed" = false ]; then
            if [ "$added_command" = true ]; then rm -f "$command"; fi
            if [ "$replaced_app" = true ]; then rm -rf "$app"; fi
            if [ -d "$stage/previous" ] && ! mv -- "$stage/previous" "$app"; then
                printf 'Previous installation kept at %s/previous\n' "$stage" >&2
                return 1
            fi
        fi
        if [ -n "$launcher_stage" ]; then rm -f "$launcher_stage"; fi
        rm -rf "$stage"
    }
    trap cleanup_user_install EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    trap 'exit 129' HUP

    mkdir "$stage/next"
    cp -R "$bundle/bin" "$bundle/lib" "$bundle/share" "$stage/next/"
    printf '%s\n' "$new_version" > "$stage/next/.raqsh-user-install"
    launcher_stage=$(mktemp "$applications/.raqsh-launcher.XXXXXXXX")
    # Exec quoting has two layers in desktop entries. Use an absolute executable
    # because the desktop session may not have ~/.local/bin on PATH.
    RAQSH_DESKTOP_PATH="$target" RAQSH_DESKTOP_ICON="$app/$icon_relative" awk '
        function escape(value, exec, result, i, char) {
            for (i = 1; i <= length(value); i++) {
                char = substr(value, i, 1)
                if (char == "\\") result = result (exec ? "\\\\\\\\" : "\\\\")
                else if (char == "\n" || char == "\r" || (exec && char == "=")) exit 1
                else if (char == "\t") result = result "\\t"
                else if (exec && char == "%") result = result "%%"
                else if (exec && char ~ /["$`]/) result = result "\\\\" char
                else result = result char
            }
            return result
        }
        /^Exec=/ { print "Exec=\"" escape(ENVIRON["RAQSH_DESKTOP_PATH"], 1) "\""; next }
        /^Icon=/ { print "Icon=" escape(ENVIRON["RAQSH_DESKTOP_ICON"], 0); next }
        { print }
        END { print "X-Raqsh-UserInstall=true" }
    ' "$desktop_entry" > "$launcher_stage" || fail "The installation path cannot be used in a desktop launcher."
    chmod 644 "$launcher_stage"

    if [ -e "$app" ]; then mv -- "$app" "$stage/previous"; fi
    mv -- "$stage/next" "$app"
    replaced_app=true
    if [ ! -L "$command" ]; then
        ln -s -- "$target" "$command"
        added_command=true
    fi
    mv -f -- "$launcher_stage" "$launcher"
    installed=true
    printf 'Raqsh installed in %s. Open Raqsh from your app menu or run %s.\n' "$app" "$command"
)

case "$(uname -s):$(uname -m)" in
    Darwin:arm64|Darwin:x86_64)
        [ "$mode" = user ] || fail "macOS installs to ~/Applications. Use --user."
        asset=raqsh-macos-universal.zip
        library_data="$HOME/Library/Application Support"
        ;;
    Linux:x86_64|Linux:amd64)
        library_data=${XDG_DATA_HOME:-"$HOME/.local/share"}
        case "$library_data" in /*) ;; *) library_data="$HOME/.local/share" ;; esac
        if [ "$mode" = user ]; then
            asset=raqsh-linux-x86_64.tar.gz
        elif command -v apt-get >/dev/null 2>&1 && command -v dpkg >/dev/null 2>&1; then
            asset=raqsh-linux-x86_64.deb
        elif command -v dnf >/dev/null 2>&1 && command -v rpm >/dev/null 2>&1; then
            asset=raqsh-linux-x86_64.rpm
        else
            fail "Raqsh requires an APT or DNF distribution on Linux."
        fi
        ;;
    *)
        fail "This platform has no Raqsh release package."
        ;;
esac

temp_dir=$(mktemp -d)
app_stage=
app_path=
cleanup() {
    if [ -n "$app_stage" ]; then
        if [ -d "$app_stage/previous.app" ] && [ ! -e "$app_path" ]; then
            mv "$app_stage/previous.app" "$app_path" || {
                printf 'Previous app kept at %s/previous.app\n' "$app_stage" >&2
                rm -rf "$temp_dir"
                return 1
            }
        fi
        rm -rf "$app_stage"
    fi
    rm -rf "$temp_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

fetch SHA256SUMS "$temp_dir/SHA256SUMS" 262144 20 || fail "Could not read the Raqsh release checksums."
fetch SHA256SUMS.minisig "$temp_dir/SHA256SUMS.minisig" 16384 20 || fail "Could not read the Raqsh release signature."
minisign -V -q -P "$trusted_key" -m "$temp_dir/SHA256SUMS" -x "$temp_dir/SHA256SUMS.minisig" \
    || fail "Raqsh release signature verification failed."
verify_asset() {
    local_name=$1
    expected=$(awk -v asset="$local_name" '$2 == asset && length($1) == 64 && $1 !~ /[^0-9a-f]/ { print $1 }' "$temp_dir/SHA256SUMS")
    [ "${#expected}" -eq 64 ] || fail "No valid checksum for $local_name."
    fetch "$local_name" "$temp_dir/$local_name" "$2" "$3" || fail "Could not read $local_name within the download limits."
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum "$temp_dir/$local_name")
    else
        actual=$(shasum -a 256 "$temp_dir/$local_name")
    fi
    [ "${actual%% *}" = "$expected" ] || fail "Checksum verification failed for $local_name."
}
# A signed release with native packages only can still be installed without sudo.
if [ "$asset" = raqsh-linux-x86_64.tar.gz ] &&
   ! awk -v wanted="$asset" '$2 == wanted { found = 1 } END { exit !found }' "$temp_dir/SHA256SUMS"; then
    if command -v dpkg-deb >/dev/null 2>&1; then
        asset=raqsh-linux-x86_64.deb
    elif command -v rpm2archive >/dev/null 2>&1 || command -v bsdtar >/dev/null 2>&1; then
        asset=raqsh-linux-x86_64.rpm
    else
        fail "This release needs dpkg-deb, rpm2archive, or bsdtar for a user install."
    fi
fi
verify_asset RELEASE-METADATA 4096 20
metadata="$temp_dir/RELEASE-METADATA"
new_version=$(sed -n '1s/^version=//p' "$metadata")
new_schema=$(sed -n '2s/^schema=//p' "$metadata")
version_valid "$new_version" &&
    printf '%s\n' "$new_schema" | awk 'NR == 1 && /^(0|[1-9][0-9]*)$/ && length <= 9 { valid = 1 } END { exit !(valid && NR == 1) }' &&
    [ "$(cat "$metadata")" = "$(printf 'version=%s\nschema=%s\n' "$new_version" "$new_schema")" ] ||
    fail "The signed release metadata is invalid."
if [ -z "$package_dir" ] && [ "$release_tag" != '@RAQSH_INSTALL_RELEASE@' ] && [ "$release_version" != "$new_version" ]; then
    fail "The signed package version does not match the installer release."
fi

check_library_schema
verify_asset "$asset" 134217728 120
package="$temp_dir/$asset"

case "$asset" in
    *.tar.gz)
        tar -xzf "$package" -C "$temp_dir"
        install_linux_user "$temp_dir/raqsh"
        ;;
    *.deb|*.rpm)
        if [ "$mode" = system ]; then
            downgrade=false
            case "$asset" in
                *.deb)
                    if info=$(dpkg-query -W -f='${db:Status-Status} ${Version}' raqsh 2>/dev/null); then
                        case "$info" in installed\ *) check_installed_version "${info#installed }" ;; esac
                    fi
                    if [ "$allow_downgrade" = true ]; then
                        as_root apt-get install -y --allow-downgrades "$package"
                    else
                        as_root apt-get install -y -o APT::Get::allow-Downgrades=false \
                            -o Dpkg::Options::=--refuse-downgrade "$package"
                    fi ;;
                *.rpm)
                    installed=false
                    if current=$(rpm -q --qf '%{VERSION}' raqsh 2>/dev/null); then
                        installed=true
                        check_installed_version "$current"
                    fi
                    if [ "$downgrade" = true ]; then
                        as_root dnf downgrade -y "$package"
                    elif [ "$installed" = true ]; then
                        as_root dnf upgrade -y "$package"
                    else
                        as_root dnf install -y "$package"
                    fi ;;
            esac
        else
            unpacked="$temp_dir/unpacked"
            mkdir "$unpacked"
            case "$asset" in
                *.deb) dpkg-deb -x "$package" "$unpacked" ;;
                *.rpm)
                    if command -v rpm2archive >/dev/null 2>&1; then
                        rpm2archive --nocompression - < "$package" > "$temp_dir/package.tar"
                        tar -xf "$temp_dir/package.tar" -C "$unpacked"
                    else
                        bsdtar -xf "$package" -C "$unpacked"
                    fi
                    ;;
            esac
            install_linux_user "$unpacked/usr"
        fi
        ;;
    *.zip)
        app_dir="$HOME/Applications"
        mkdir -p "$app_dir"
        app_path="$app_dir/Raqsh.app"
        [ ! -L "$app_path" ] || fail "The installation path is a symbolic link: $app_path"
        if [ -e "$app_path" ]; then
            [ -d "$app_path" ] || fail "The installation path is not an app: $app_path"
            current=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app_path/Contents/Info.plist" 2>/dev/null || :)
            check_installed_version "$current"
        fi
        app_stage=$(mktemp -d "$app_dir/.raqsh-install.XXXXXXXX")
        ditto -x -k "$package" "$app_stage"
        app="$app_stage/Raqsh.app"
        codesign --verify --deep --strict "$app"
        [ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$new_version" ] ||
            fail "The app version does not match the signed release."
        if [ -e "$app_path" ]; then
            mv "$app_path" "$app_stage/previous.app"
        fi
        mv "$app" "$app_path"
        printf 'Raqsh installed in %s.\n' "$app_path"
        ;;
esac
