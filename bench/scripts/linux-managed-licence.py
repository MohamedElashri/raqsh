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
import sqlite3
import time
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
    sign_in = parse_qs(urlparse(url).query)["id"][0]
    page = browser.open(f"{ORIGIN}/auth/start?desktopSignIn={sign_in}", timeout=6).read().decode()
    csrf = re.search(r'name="csrf" value="([^"]+)"', page)[1]
    request = Request(f"{ORIGIN}/desktop/sign-in", urlencode({"csrf": csrf, "signIn": sign_in}).encode(),
                      {"Origin": ORIGIN, "Content-Type": "application/x-www-form-urlencoded"})
    assert b"Sign-in approved" in browser.open(request, timeout=6).read()
    account = browser.open(f"{ORIGIN}/account", timeout=6).read().decode()
    assert "Each person needs their own licence and account." in account
    return browser, re.search(r"Account reference <code>([^<]+)", account)[1]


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
                    assert invoke(web, "license_status")["state"] == "signInRequired"
                    project = invoke(web, "list_projects", {"offset": 0})["items"][0]["id"]
                    invoke(web, "create_board", {"project": project, "title": "Blocked"}, denied="Sign in or renew your licence")
                    web.click(".licence-link")
                    button(web, "Sign in")
                    url = wait_until(lambda: approval_url.read_text().strip() if approval_url.exists() else None, "browser sign-in URL")
                    assert url.startswith(f"{ORIGIN}/desktop/sign-in?id=")
                    (fixture / "lease-seconds").write_text("12")
                    _, account = approve(url)
                    wait_until(lambda: shows(web, ".about-licence", "Full trial. Offline editing"), "trial sign-in")
                    assert invoke(web, "license_status")["kind"] == "trial"
                    assert (library / "licence-grant.json").stat().st_mode & 0o777 == 0o600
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
                        invoke(web, "create_board", {"project": project, "title": "Blocked"}, denied="Sign in or renew your licence")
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

                    close_board(web)
                    wait_until(lambda: web.evaluate('return !!document.querySelector(".edition-label.licence-link");'),
                               "return to the licence launcher")
                    (fixture / "lease-seconds").unlink()
                    with sqlite3.connect(fixture / "accounts.sqlite") as db:
                        db.execute("UPDATE account SET trial_start=? WHERE id=?", (int(time.time()) - 28 * 86400, account))
                    web.click(".edition-label.licence-link")
                    button(web, "Sign out of this app")
                    wait_until(lambda: shows(web, ".about-licence", "Sign in to start your trial"), "sign out before first expired sign-in")
                    approval_url.unlink()
                    button(web, "Sign in")
                    url = wait_until(lambda: approval_url.read_text().strip() if approval_url.exists() else None, "expired account sign-in URL")
                    browser, signed_in_account = approve(url)
                    assert signed_in_account == account
                    wait_until(lambda: shows(web, ".about-licence", "Your trial has ended"), "expired account stays signed in")
                    assert invoke(web, "license_status")["canRenew"]
                    invoke(web, "create_board", {"project": project, "title": "Blocked"}, denied="Sign in or renew your licence")
                    operator_env = {**os.environ, "RAQSH_LICENCE_ORIGIN": "https://fixture.example.test",
                                    "RAQSH_LICENCE_DB": str(fixture / "accounts.sqlite")}
                    operator = ["node", ROOT / "services/licensing/operator.mjs"]
                    subprocess.run([*operator, "purchase", account, "local-order-001"], check=True, env=operator_env)
                    web.evaluate("window.setTimeout(() => window.dispatchEvent(new Event('online')), 5200);")
                    wait_until(lambda: shows(web, ".about-licence", "Licence active. Offline editing"),
                               "automatic paid renewal after purchase", timeout=15)
                    (fixture / "lease-seconds").write_text("8")
                    button(web, "Renew licence")
                    wait_until(lambda: invoke(web, "license_status").get("expiresAt", 0) <= time.time() + 8,
                               "short paid renewal")
                    os.kill(service_pid, signal.SIGSTOP)
                    try:
                        wait_until(lambda: shows(web, ".about-licence", "Offline editing access has expired"),
                                   "paid grant expiry offline", timeout=15)
                    finally:
                        (fixture / "lease-seconds").unlink()
                        os.kill(service_pid, signal.SIGCONT)
                    web.evaluate("window.setTimeout(() => window.dispatchEvent(new Event('online')), 5200);")
                    wait_until(lambda: shows(web, ".about-licence", "Licence active. Offline editing"),
                               "automatic paid renewal after reconnect", timeout=15)
                    subprocess.run([*operator, "retire-licence-service"], check=True, env=operator_env)
                    html = browser.open(f"{ORIGIN}/account", timeout=6).read().decode()
                    csrf = re.search(r'name="csrf" value="([^"]+)"', html)[1]
                    request = Request(f"{ORIGIN}/account/offline-licence", urlencode({"csrf": csrf}).encode(),
                                      {"Origin": ORIGIN, "Content-Type": "application/x-www-form-urlencoded"})
                    offline_key = browser.open(request, timeout=6).read().decode().strip()
                    button(web, "Done")
                    paid_board = invoke(web, "create_board", {"project": project, "title": "Paid editing restored"})
                    assert paid_board["title"] == "Paid editing restored"
                    finish(web)

                with session(binary) as web:
                    wait_until(lambda: shows(web, ".licence-link", "Licensed"), "signed paid grant on restart")
                    web.click(".licence-link")
                    button(web, "Sign out of this app")
                    wait_until(lambda: shows(web, ".about-licence", "Sign in to start your trial"), "local sign-out")
                    assert invoke(web, "license_status")["state"] == "signInRequired"
                    assert not (library / "licence-grant.json").exists()
                    open_disclosure(web, ".about-licence details")
                    web.evaluate('document.querySelector("#offline-licence").value = arguments[0];', offline_key)
                    button(web, "Install offline licence")
                    wait_until(lambda: shows(web, ".about-licence", "Offline licence active"), "offline key installed")
                    assert invoke(web, "license_status")["state"] == "offlineLicensed"
                    finish(web)

                os.kill(service_pid, signal.SIGSTOP)
                try:
                    with session(binary) as web:
                        wait_until(lambda: shows(web, ".licence-link", "Licensed"), "offline licence on restart without server")
                        paid_board = invoke(web, "create_board", {"project": project, "title": "Offline retirement licence"})
                        assert paid_board["title"] == "Offline retirement licence"
                        finish(web)
                finally:
                    os.kill(service_pid, signal.SIGCONT)
                expected = {"/v1/sign-ins": ["secretHash"], "/v1/sign-ins/complete": ["id", "secret"],
                            "/v1/renew": ["renewal"]}
                observed = [json.loads(line) for line in (fixture / "licence-traffic.jsonl").read_text().splitlines()]
                assert {record["path"] for record in observed} == expected.keys()
                assert all(record["fields"] == expected[record["path"]] for record in observed)
        finally:
            os.environ["PATH"] = old_path
            os.environ.pop("RAQSH_TEST_APPROVAL_URL", None)
    print("Verified browser approval, offline writes and export, expired sign-in, paid reconnect, sign-out, offline import, and restart without the service.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("previous", type=Path)
    parser.add_argument("fixture", type=Path)
    parser.add_argument("service_pid", type=int)
    args = parser.parse_args()
    run(args.binary, args.previous, args.fixture, args.service_pid)
