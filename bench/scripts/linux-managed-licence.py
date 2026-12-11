#!/usr/bin/env python3
"""Exercise managed licensing in the native app against the loopback service fixture."""
import argparse
from http.cookiejar import CookieJar
import json
import os
from pathlib import Path
import re
from runpy import run_path
import signal
import subprocess
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import HTTPCookieProcessor, Request, build_opener
from uuid import uuid4

from webkit_driver import close_board, isolated_library, open_disclosure, process_birth, wait_until, webdriver

helpers = run_path(str(Path(__file__).with_name("linux-licensing.py")))
button, invoke, shows, ready, request_window_close = (
    helpers[name] for name in ("button", "invoke", "shows", "ready", "request_window_close")
)
mcp, native_path = helpers["mcp"], helpers["native_path"]
ROOT = Path(__file__).resolve().parents[2]
ORIGIN = "http://127.0.0.1:18347"


def approve(url):
    browser = build_opener(HTTPCookieProcessor(CookieJar()))
    pairing = parse_qs(urlparse(url).query)["id"][0]
    page = browser.open(f"{ORIGIN}/auth/start?pairing={pairing}", timeout=6).read().decode()
    csrf = re.search(r'name="csrf" value="([^"]+)"', page)[1]
    request = Request(f"{ORIGIN}/activate", urlencode({"csrf": csrf, "pairing": pairing}).encode(),
                      {"Origin": ORIGIN, "Content-Type": "application/x-www-form-urlencoded"})
    assert b"Installation approved" in browser.open(request, timeout=6).read()
    account = browser.open(f"{ORIGIN}/account", timeout=6).read().decode()
    assert "Devices (" in account
    return re.search(r"Account reference <code>([^<]+)", account)[1]


def run(binary, previous, fixture, service_pid):
    with isolated_library() as root:
        opener = root / "xdg-open"
        opener.write_text('#!/bin/sh\nprintf "%s\\n" "$1" > "$RAQSH_TEST_APPROVAL_URL"\n')
        opener.chmod(0o700)
        approval_url = root / "approval-url"
        old_path = os.environ["PATH"]
        os.environ.update(PATH=f"{root}:{old_path}", RAQSH_TEST_APPROVAL_URL=str(approval_url))
        try:
            with webdriver() as (session, driver):
                def finish(web, app=binary):
                    request_window_close(web)
                    wait_until(lambda: process_birth(driver, app) is None, "app exit")
                    web.terminated = True

                with session(previous, ["--fixture=empty"]) as web:
                    ready(web)
                    close_board(web)
                    wait_until(lambda: shows(web, ".board-link", "empty"), "saved existing board")
                    finish(web, previous)
                library = root / "data/dev.local.raqsh/library"
                (library / "preferences.json").write_text('{"onboardingVersion":2}')

                with session(binary) as web:
                    wait_until(lambda: shows(web, ".licence-link", "Licence"), "licence launcher")
                    assert invoke(web, "license_status")["state"] == "activationRequired"
                    project = invoke(web, "list_projects", {"offset": 0})["items"][0]["id"]
                    invoke(web, "create_board", {"project": project, "title": "Blocked"}, denied="Activate or renew Raqsh")
                    web.click(".licence-link")
                    button(web, "Activate this device")
                    url = wait_until(lambda: approval_url.read_text().strip() if approval_url.exists() else None, "browser activation URL")
                    assert url.startswith(f"{ORIGIN}/activate?id=")
                    (fixture / "lease-seconds").write_text("12")
                    account = approve(url)
                    wait_until(lambda: shows(web, ".about-licence", "Full trial. Offline editing"), "activated trial")
                    assert invoke(web, "license_status")["kind"] == "trial"
                    button(web, "Done")

                    web.evaluate("""
                        const fetch = window.fetch;
                        window.fetch = function(...args) {
                            return fetch.apply(this, args).then(reply => {
                                if (String(args[0]).endsWith('/open_board')) {
                                    void reply.clone().json().then(value => { window.testScope = value.scope; });
                                }
                                return reply;
                            });
                        };
                    """)
                    # The desktop uses the cached grant when the service stops responding.
                    os.kill(service_pid, signal.SIGSTOP)
                    try:
                        project_link = 'section[aria-label="Projects"] .project-link:not(:disabled)'
                        wait_until(lambda: web.evaluate("return !!document.querySelector(arguments[0]);", project_link), "project list")
                        web.click(project_link)
                        wait_until(lambda: shows(web, ".board-link", "empty"), "existing board")
                        web.click(".board-link")
                        ready(web)
                        scope = wait_until(lambda: web.evaluate("return window.testScope;"), "open board scope")
                        assert web.evaluate('return !!document.querySelector(".lean-toolbar");')
                        offline_board = invoke(web, "create_board", {"project": project, "title": "Offline grant"})
                        assert offline_board["title"] == "Offline grant"
                        pairing = invoke(web, "pair_client", {"scope": scope, "label": "Licence test", "projectWide": True, "provider": None})
                        credential = json.loads((library / "pairings" / f"{pairing['id']}.json").read_text())
                        create = {"title": "MCP board", "operationId": str(uuid4())}
                        assert mcp(root, credential, "board_open", create)["title"] == "MCP board"
                        wait_until(lambda: shows(web, ".lean-status", "Read-only board"), "offline grant expiry", timeout=20)
                        invoke(web, "create_board", {"project": project, "title": "Blocked"}, denied="Activate or renew Raqsh")
                        mcp(root, credential, "board_open", {**create, "operationId": str(uuid4())}, denied=True)
                        assert mcp(root, credential, "board_open", {"boardId": scope["boardId"]})["title"] == "empty"
                        open_disclosure(web, ".board-header")
                        open_disclosure(web, ".export-menu")
                        button(web, "Board file…")
                        file = root / "after-managed-expiry.raqsh"
                        native_path("Export board", file)
                        wait_until(file.is_file, "existing board export while offline")
                        assert json.loads(file.read_text())["format"] == "dev.local.raqsh.board"
                    finally:
                        os.kill(service_pid, signal.SIGCONT)

                    (fixture / "lease-seconds").unlink()
                    subprocess.run(["node", ROOT / "services/licensing/operator.mjs", "purchase", account, "local-order-001"], check=True,
                                   env={**os.environ, "RAQSH_LICENCE_ORIGIN": "https://fixture.example.test",
                                        "RAQSH_LICENCE_DB": str(fixture / "accounts.sqlite")})
                    button(web, "Manage licence")
                    button(web, "Renew licence")
                    wait_until(lambda: shows(web, ".about-licence", "Licence active. Offline editing"), "paid renewal")
                    button(web, "Done")
                    wait_until(lambda: web.evaluate('return !!document.querySelector(".lean-toolbar");'), "paid editing restored")
                    close_board(web)
                    finish(web)

                with session(binary) as web:
                    wait_until(lambda: shows(web, ".licence-link", "Licensed"), "signed paid grant on restart")
                    finish(web)
                expected = {"/v1/pairings": ["key"], "/v1/pairings/complete": ["id", "proof"],
                            "/v1/challenges": ["device"], "/v1/renew": ["device", "nonce", "proof"]}
                observed = [json.loads(line) for line in (fixture / "licence-traffic.jsonl").read_text().splitlines()]
                assert {record["path"] for record in observed} == expected.keys()
                assert all(record["fields"] == expected[record["path"]] for record in observed)
        finally:
            os.environ["PATH"] = old_path
            os.environ.pop("RAQSH_TEST_APPROVAL_URL", None)
    print("Verified browser approval, desktop and MCP offline writes, expiry and export, paid renewal, restart, and request fields.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("previous", type=Path)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("service_pid", type=int)
    args = parser.parse_args()
    run(args.binary, args.previous, args.fixture, args.service_pid)
