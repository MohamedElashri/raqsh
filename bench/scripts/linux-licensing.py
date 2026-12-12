#!/usr/bin/env python3
"""Exercise a trial build using a key signed by scripts/issue-license.mjs."""

import argparse
import base64
import json
from pathlib import Path
from runpy import run_path
import socket
import struct
import time
from uuid import uuid4

from webkit_driver import close_board, isolated_library, open_disclosure, process_birth, wait_until, webdriver

helpers = run_path(str(Path(__file__).with_name("linux-p1-proof.py")))
button, native_path, ready, request_window_close, text = (
    helpers[name] for name in ("button", "native_path", "ready", "request_window_close", "text")
)


def shows(web, selector, expected):
    return web.evaluate("return document.querySelector(arguments[0])?.textContent.includes(arguments[1]);",
                        selector, expected)


def invoke(web, command, args=None, denied=False):
    reply = web.evaluate("""
        const [command, args, done] = arguments;
        window.__TAURI_INTERNALS__.invoke(command, args).then(
            value => done({ value }), error => done({ error: String(error) }));
    """, command, args or {}, asynchronous=True)
    if denied:
        message = "The trial has ended" if denied is True else denied
        assert message in reply.get("error", ""), (command, reply)
        return None
    assert "error" not in reply, (command, reply)
    return reply.get("value")


def mcp(root, credential, tool, arguments, denied=False):
    request = json.dumps({"version": 1, "requestId": str(uuid4()), "credential": credential,
                          "call": {"tool": tool, "arguments": arguments}}).encode()
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(5)
        connection.connect(str(root / "runtime/bridge.sock"))
        connection.sendall(struct.pack(">I", len(request)) + request)
        with connection.makefile("rb") as stream:
            length = struct.unpack(">I", stream.read(4))[0]
            result = json.loads(stream.read(length))["result"]
    if denied:
        assert result.get("Err", {}).get("code") == "licence_required", (tool, result)
        return None
    assert "Ok" in result, (tool, result)
    return result["Ok"]


def run(binary, key, previous_build=None):
    with isolated_library() as root, webdriver() as (session, driver):
        library = root / "data/dev.local.raqsh/library"
        marker = library / "trial-start"
        installed = library / "licence.key"

        def finish(web, app=binary):
            request_window_close(web)
            wait_until(lambda: process_birth(driver, app) is None, "app exit")
            web.terminated = True

        seed = previous_build or binary
        with session(seed, ["--fixture=empty"]) as web:
            ready(web)
            close_board(web)
            wait_until(lambda: shows(web, ".board-link", "empty"), "saved fixture board")
            finish(web, seed)
        if previous_build:
            assert not marker.exists()
        (library / "preferences.json").write_text('{"onboardingVersion":2}')

        with session(binary) as web:
            wait_until(marker.is_file, "trial start on first launch")
            assert abs(int(time.time()) - json.loads(marker.read_text())["started"]) < 60
            wait_until(lambda: shows(web, ".licence-link", "Free trial"), "trial launcher ready")
            web.click(".licence-link")
            wait_until(lambda: shows(web, '.about-licence [role="status"]', "28 days left in your 28-day trial"),
                       "full trial status")
            web.call("POST", "/window/rect", {"width": 480, "height": 360})
            assert web.evaluate("""
                const dialog = document.querySelector('dialog.about-settings');
                return dialog.scrollWidth <= dialog.clientWidth;
            """)
            button(web, "Done")
            project = invoke(web, "list_projects", {"offset": 0})["items"][0]["id"]
            board = invoke(web, "list_boards", {"project": project, "offset": 0})["items"][0]["id"]
            opened = invoke(web, "open_board", {"project": project, "board": board})
            scope = opened["scope"]
            card = str(uuid4())
            node = {"id": card, "kind": "task", "title": "Existing task", "description": "This stays readable.",
                    "status": "todo", "priority": "normal", "dropped": False, "x": 80, "y": 100,
                    "width": 215, "height": 80, "parent": None, "order": 0, "revision": 0}
            operation = {"id": str(uuid4()), "expectedRevision": 0, "changes": [{"type": "setNode", "node": node}]}
            invoke(web, "apply_operation", {"scope": scope, "operation": operation})
            pairing = invoke(web, "pair_client", {"scope": scope, "label": "Trial test", "projectWide": True, "provider": None})
            credential = json.loads((library / "pairings" / f"{pairing['id']}.json").read_text())
            assert mcp(root, credential, "board_get", {"boardId": board})["page"]["items"][0]["title"] == node["title"]
            invoke(web, "close_board", {"scope": scope})
            finish(web)

        cutoff_start = int(time.time()) - 28 * 86_400 + 15
        marker.write_text(str(cutoff_start))
        with session(binary) as web:
            wait_until(lambda: shows(web, ".licence-link", "Free trial"), "trial library")
            project_link = 'section[aria-label="Projects"] .project-link:not(:disabled)'
            wait_until(lambda: web.evaluate("return !!document.querySelector(arguments[0]);", project_link), "project list")
            web.click(project_link)
            wait_until(lambda: shows(web, ".board-link", "empty"), "existing board")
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
            web.click(".board-link")
            ready(web)
            scope = wait_until(lambda: web.evaluate("return window.testScope;"), "active board scope")
            wait_until(lambda: web.evaluate('return !!document.querySelector(".lean-toolbar");'), "editable board before expiry")
            wait_until(lambda: shows(web, ".lean-status", "Read-only board"), "expiry while a board is open", timeout=20)
            assert not web.evaluate('return !!document.querySelector(".lean-toolbar");')
            operation = {**operation, "id": str(uuid4()), "expectedRevision": 1}
            invoke(web, "apply_operation", {"scope": scope, "operation": operation}, denied=True)
            invoke(web, "save_drawing", {"scope": scope, "expected": 0, "generation": 1, "drawing": opened["drawing"]}, denied=True)
            invoke(web, "create_board", {"project": project, "title": "Blocked"}, denied=True)
            invoke(web, "rename_board", {"project": project, "board": board, "title": "Blocked"}, denied=True)
            invoke(web, "delete_board", {"project": project, "board": board}, denied=True)
            invoke(web, "import_board", {"project": project, "input": "{}"}, denied=True)
            assert mcp(root, credential, "board_open", {"boardId": board})["id"] == board
            mcp(root, credential, "board_open", {"title": "Blocked", "operationId": str(uuid4())}, denied=True)
            mcp(root, credential, "board_apply", {"boardId": board, "operation": operation}, denied=True)
            status = {"boardId": board, "taskId": card, "status": "inProgress", "operationId": str(uuid4()), "expectedRevision": 1}
            mcp(root, credential, "board_set_task_status", status, denied=True)
            open_disclosure(web, ".board-header")
            open_disclosure(web, ".export-menu")
            button(web, "Board file…")
            exported = root / "after-trial.raqsh"
            native_path("Export board", exported)
            wait_until(exported.is_file, "board export after expiry")
            document = json.loads(exported.read_text())
            assert document["format"] == "dev.local.raqsh.board"
            assert document["nodes"][0]["title"] == node["title"]
            wait_until(lambda: shows(web, ".lean-status", "Export saved."), "board export completed")
            open_disclosure(web, ".board-header")
            open_disclosure(web, ".export-menu")
            button(web, "SVG…")
            preview = root / "after-trial.svg"
            native_path("Export board", preview)
            wait_until(preview.is_file, "preview export after expiry")
            assert "<svg" in preview.read_text()
            button(web, "Manage licence")

            prefix, _, signature = key.split(".")
            changed = base64.urlsafe_b64encode(b'{"product":"raqsh.desktop.individual.v1","order":"tampered"}')
            text(web, "#licence-key", f"{prefix}.{changed.decode().rstrip('=')}.{signature}")
            button(web, "Install licence")
            wait_until(lambda: shows(web, '.about-licence [role="alert"]', "valid Raqsh licence key"),
                       "tampered key rejection")
            assert not installed.exists()
            text(web, "#licence-key", key)
            button(web, "Install licence")
            wait_until(lambda: shows(web, '.about-licence [role="status"]', "licence is installed"), "verified licence")
            assert installed.read_text() == key
            assert installed.stat().st_mode & 0o777 == 0o600
            assert json.loads(marker.read_text())["started"] == cutoff_start
            button(web, "Done")
            wait_until(lambda: web.evaluate('return !!document.querySelector(".lean-toolbar");'), "editing restored without restart")
            assert mcp(root, credential, "board_set_task_status", status)["revision"] == 2
            wait_until(lambda: web.evaluate('return document.querySelector("[data-card-id]")?.dataset.status === "inProgress";'), "restored MCP update")
            restored = {**operation, "expectedRevision": 2, "changes": [{"type": "setNode", "node": {**node, "id": str(uuid4()), "title": "After licence"}}]}
            assert invoke(web, "apply_operation", {"scope": scope, "operation": restored})["revision"] == 3
            drawing = {"scope": scope, "expected": 0, "generation": 1, "drawing": opened["drawing"]}
            assert invoke(web, "save_drawing", drawing) == 1
            close_board(web)
            finish(web)

        with session(binary) as web:
            wait_until(lambda: shows(web, ".licence-link", "Licensed"), "persisted licence after restart")
            finish(web)
    print("Verified live trial expiry, rejected desktop and MCP writes, board export, and immediate and persistent unlock.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("key_file", type=Path)
    parser.add_argument("--previous-build", type=Path, help="Seed the test board with an older build.")
    args = parser.parse_args()
    run(args.binary, args.key_file.read_text().strip(), args.previous_build)
