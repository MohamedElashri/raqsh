#!/usr/bin/env python3
"""Exercise the release installer with a real archive and isolated user paths."""

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile


ASSET = "raqsh-linux-x86_64.tar.gz"
DEB = "raqsh-linux-x86_64.deb"
INSTALLER = Path(__file__).resolve().parents[2] / "install.sh"


def write_command(directory, name, body):
    path = directory / name
    path.write_text(f"#!/bin/sh\n{body}\n")
    path.chmod(0o755)
    return path


def install(env, *arguments, success=True):
    result = subprocess.run(["sh", str(INSTALLER), *arguments], env=env, text=True, capture_output=True)
    assert (result.returncode == 0) == success, result.stdout + result.stderr
    return result.stdout + result.stderr


def checksum(package):
    with package.open("rb") as stream:
        return f'{hashlib.file_digest(stream, "sha256").hexdigest()}  {package.name}\n'


def verify(archive, legacy_deb, release_metadata):
    with tempfile.TemporaryDirectory(prefix="raqsh-user-install-") as directory:
        root = Path(directory)
        home = root / 'User "home"'
        data = root / "User data"
        downloads = root / "downloads"
        commands = root / "commands"
        for path in (home, data, downloads, commands):
            path.mkdir()
        package = downloads / ASSET
        package.symlink_to(archive.resolve(strict=True))
        checksums = downloads / "SHA256SUMS"
        private_key = root / "installer.key"
        public_key = root / "installer.pub"
        subprocess.run(["minisign", "-G", "-W", "-s", private_key, "-p", public_key], check=True, capture_output=True)
        signature = checksums.with_suffix(".minisig")
        metadata = downloads / "RELEASE-METADATA"
        fixture = release_metadata.read_text().splitlines() if release_metadata else ["version=2026.12.1", "schema=4"]
        current_version = fixture[0].removeprefix("version=")
        current_schema = int(fixture[1].removeprefix("schema="))

        def make_metadata(version=current_version, schema=current_schema):
            metadata.write_text(f"version={version}\nschema={schema}\n")

        def sign_checksums(assets):
            checksums.write_text(assets + checksum(metadata))
            subprocess.run(["minisign", "-S", "-q", "-s", private_key, "-m", checksums, "-x", signature], check=True)

        make_metadata()
        corrupt_checksum = f'{"0" * 64}  {ASSET}\n'
        checksums.write_text(corrupt_checksum)

        write_command(commands, "curl", '''
            for argument do
                case "$argument" in https://*) asset=${argument##*/} ;; esac
                destination=$argument
            done
            cp "$RAQSH_TEST_DOWNLOADS/$asset" "$destination"
        ''')
        write_command(commands, "sudo", '''
            touch "$RAQSH_TEST_DOWNLOADS/sudo-was-called"
            exit 1
        ''')
        env = dict(os.environ, HOME=str(home), XDG_DATA_HOME=str(data),
                   PATH=f"{commands}:{os.environ['PATH']}", RAQSH_TEST_DOWNLOADS=str(downloads),
                   RAQSH_INSTALL_PUBLIC_KEY=public_key.read_text().splitlines()[1])

        checksums.write_bytes(b"x" * (256 * 1024 + 1))
        assert "Could not read the Raqsh release checksums" in install(env, success=False)
        assert not (home / ".local").exists()
        checksums.write_text(corrupt_checksum)
        assert "Could not read the Raqsh release signature" in install(env, success=False)
        sign_checksums(corrupt_checksum)
        checksums.write_text(checksum(package))
        assert "signature verification failed" in install(env, success=False)
        checksums.write_text(corrupt_checksum + checksum(metadata))
        assert "Checksum verification failed" in install(env, success=False)
        assert not (home / ".local").exists()
        if legacy_deb:
            old_package = downloads / DEB
            old_package.symlink_to(legacy_deb.resolve(strict=True))
            old_version = subprocess.check_output(["dpkg-deb", "-f", old_package, "Version"], text=True).strip()
            make_metadata(old_version)
            sign_checksums(checksum(old_package))
            install(env)
            assert (home / ".local/opt/raqsh/bin/raqsh-mcp").is_file()
            make_metadata()
        sign_checksums(checksum(package))
        install(env)

        app = home / ".local/opt/raqsh"
        command = home / ".local/bin/raqsh"
        launcher = data / "applications/raqsh-user.desktop"
        assert command.resolve(strict=True) == app / "bin/raqsh"
        assert next(app.glob("lib/*/licenses/Raqsh-LICENSE.txt")).is_file()
        assert "X-Raqsh-UserInstall=true" in launcher.read_text()
        subprocess.run([app / "bin/raqsh-mcp", "--help"], env=env, check=True, capture_output=True)
        if validator := shutil.which("desktop-file-validate"):
            subprocess.run([validator, launcher], check=True)

        library = data / "dev.local.raqsh/library"
        library.mkdir(parents=True)
        (library / "preferences.json").write_text('{"appearance":"dark"}')
        (app / "previous-install").touch()
        move = write_command(commands, "mv", '''
            for destination do :; done
            case "$destination" in */raqsh-user.desktop) exit 1 ;; esac
            exec /bin/mv "$@"
        ''')
        install(env, "--user", success=False)
        assert (app / "previous-install").is_file()
        assert command.resolve(strict=True) == app / "bin/raqsh"
        move.unlink()

        install(env, "--user")
        assert not (app / "previous-install").exists()
        assert command.resolve(strict=True) == app / "bin/raqsh"
        assert (library / "preferences.json").read_text() == '{"appearance":"dark"}'

        write_command(commands, "curl", "exit 1")
        install(env, "--from-directory", str(downloads))
        assert command.resolve(strict=True) == app / "bin/raqsh"
        offline = ("--from-directory", str(downloads))
        marker = app / ".raqsh-user-install"

        def release(version, schema=current_schema):
            make_metadata(version, schema)
            sign_checksums(checksum(package))

        assert marker.read_text() == current_version + "\n"
        release("0.2.0")
        assert "Use --allow-downgrade" in install(env, *offline, success=False)
        assert marker.read_text() == current_version + "\n"
        database = library / "boards.sqlite3"
        with sqlite3.connect(database) as db:
            db.execute(f"PRAGMA user_version={current_schema + 1}")
            db.execute("CREATE TABLE preserve_me (value TEXT)")
            db.execute("INSERT INTO preserve_me VALUES ('saved board')")
        original_database = database.read_bytes()
        assert f"local library uses schema {current_schema + 1}" in install(env, *offline, "--allow-downgrade", success=False)
        assert marker.read_text() == current_version + "\n"
        assert database.read_bytes() == original_database
        release("0.2.0", current_schema + 1)
        journal = database.with_name(f"{database.name}-journal")
        journal.write_bytes(b"fixture")
        assert "active journal" in install(env, *offline, "--allow-downgrade", success=False)
        journal.unlink()
        install(env, *offline, "--allow-downgrade")
        assert marker.read_text() == "0.2.0\n"
        assert database.read_bytes() == original_database
        marker.write_text("")
        assert "installed Raqsh version is unknown" in install(env, *offline, success=False)
        install(env, *offline, "--allow-downgrade")

        command.unlink()
        command.write_text("Unrelated user file")
        assert "An unrelated command already exists" in install(env, "--from-directory", str(downloads), success=False)
        assert command.read_text() == "Unrelated user file"
        assert not (downloads / "sudo-was-called").exists()
        assert not list(app.parent.glob(".raqsh-install.????????"))
    print("Linux user install passed signature checks, offline upgrades, rollback, and downgrade and schema protections.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--legacy-deb", type=Path)
    parser.add_argument("--release-metadata", type=Path)
    args = parser.parse_args()
    verify(args.archive, args.legacy_deb, args.release_metadata)
