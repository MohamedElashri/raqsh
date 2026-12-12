#!/usr/bin/env python3
"""Verify a signed package upgrade inside a disposable Linux container."""

import argparse
import os
from pathlib import Path
import runpy
import subprocess


def install(directory, package):
    assets = ("SHA256SUMS", "SHA256SUMS.minisig", "RELEASE-METADATA", package)
    with subprocess.Popen(["/usr/bin/raqsh", "--install-system-update"], stdin=subprocess.PIPE,
                          stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as process:
        for asset in assets:
            data = (directory / asset).read_bytes()
            try:
                process.stdin.write(len(data).to_bytes(4, "big"))
                process.stdin.write(data)
            except BrokenPipeError:
                break
        try:
            process.stdin.close()
        except BrokenPipeError:
            pass
        error = process.stderr.read().decode()
        return process.wait(), error


def verify_upgrade(package_format, old, new):
    package = f"raqsh-linux-x86_64.{package_format}"
    version_command = (
        ["dpkg-query", "-W", "-f=${Version}", "raqsh"] if package_format == "deb"
        else ["rpm", "-q", "--qf", "%{VERSION}", "raqsh"]
    )
    expected = (new / "RELEASE-METADATA").read_text().splitlines()[0].removeprefix("version=")
    code, error = install(new, package)
    assert code == 0, error
    assert subprocess.check_output(version_command, text=True) == expected

    for package_release in (new, old):
        code, error = install(package_release, package)
        assert code != 0 and "already installed" in error, error
        assert subprocess.check_output(version_command, text=True) == expected
    print(f"{package_format.upper()} verified the signed upgrade and rejected reinstall and rollback.")


def existing_board(action, root):
    from webkit_driver import close_board, wait_until, webdriver

    helpers = runpy.run_path(str(Path(__file__).with_name("linux-p1-proof.py")))
    root = root.resolve(strict=True)
    paths = {
        "XDG_DATA_HOME": "data", "XDG_CONFIG_HOME": "config", "XDG_CACHE_HOME": "cache",
        "RAQSH_BENCH_PROJECT": "worktree", "RAQSH_RUNTIME_DIR": "runtime",
    }
    for key, leaf in paths.items():
        path = root / leaf
        path.mkdir(mode=0o700, exist_ok=True)
        os.environ[key] = str(path)
    title = "Board saved before the signed upgrade"
    with webdriver() as (open_web, _), open_web("/usr/bin/raqsh", ("--fixture=empty",)) as web:
        helpers["ready"](web)
        if action == "seed":
            helpers["add"](web, title)
        wait_until(lambda: helpers["card_id"](web, title), "persisted upgrade fixture")
        if action == "reopen":
            helpers["add"](web, "First edit after the upgrade")
            helpers["revision"](web, 2)
        close_board(web)
        wait_until(lambda: web.evaluate('return !!document.querySelector(".library .board-link");'), "closed fixture")
    print(f"{action} verified with the installed desktop and the isolated library.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="action", required=True)
    upgrade = modes.add_parser("upgrade")
    upgrade.add_argument("format", choices=("deb", "rpm"))
    upgrade.add_argument("old", type=Path)
    upgrade.add_argument("new", type=Path)
    for action in ("seed", "reopen"):
        modes.add_parser(action).add_argument("root", type=Path)
    args = parser.parse_args()
    if args.action == "upgrade":
        verify_upgrade(args.format, args.old, args.new)
    else:
        existing_board(args.action, args.root)


if __name__ == "__main__":
    main()
