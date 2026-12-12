#!/usr/bin/env python3
"""Check recovery after committed desktop commands lose their WebKit reply."""

import argparse
import json
import os
from pathlib import Path
import runpy
import select
import sqlite3
import subprocess
from unittest.mock import patch
from uuid import uuid4

from webkit_driver import close_board, isolated_library, open_disclosure, wait_until, webdriver

helpers = runpy.run_path(str(Path(__file__).with_name("linux-p1-proof.py")))
editing = runpy.run_path(str(Path(__file__).with_name("linux-editing.py")))


def lose_reply(web, command):
    web.evaluate("""
        const command = arguments[0];
        const underlying = window.fetch;
        let next = true;
        window.recoveryCommitted = false;
        window.fetch = function(url, options) {
            if (!next || String(url).split('/').at(-1) !== command) return underlying.apply(this, arguments);
            next = false;
            return underlying.apply(this, arguments).then(reply => {
                window.recoveryCommitted = reply.headers.get('Tauri-Response') === 'ok';
                return new Response(JSON.stringify('Fixture lost the reply'), {
                    headers: { 'Tauri-Response': 'error', 'Content-Type': 'application/json' },
                });
            });
        };
    """, command)


def wait_for_lost(web):
    wait_until(lambda: web.evaluate('return window.recoveryCommitted && document.body.innerText.includes("Fixture lost the reply");'),
               "committed request with a lost reply")


def ownership(web):
    helpers["ready"](web)
    lose_reply(web, "close_board")
    close_board(web)
    wait_for_lost(web)
    helpers["button"](web, "Retry close")
    wait_until(lambda: web.evaluate('return !!document.querySelector(".library .board-link");'), "closed board")

    lose_reply(web, "open_board")
    web.click(".library .board-link")
    wait_for_lost(web)
    web.click(".library .board-link")
    helpers["ready"](web)
    for action, resume in (
        ("Keep editing", lambda: helpers["button"](web, "Keep editing")),
        ("cancel event", lambda: web.evaluate('document.querySelector(".lean-close").dispatchEvent(new Event("cancel", {cancelable: true}));')),
        ("Escape", lambda: editing["key"](web, editing["ESCAPE"])),
    ):
        lose_reply(web, "close_board")
        close_board(web)
        wait_for_lost(web)
        resume()
        wait_until(lambda: web.evaluate('return !document.querySelector(".lean-close");'), f"resumed with {action}")
        helpers["ready"](web)
        helpers["add"](web, f"Saved after {action}")
        wait_until(lambda: helpers["card_id"](web, f"Saved after {action}"), "save with recovered ownership")
        web.click('[data-history="undo"]')
        wait_until(lambda: not helpers["card_id"](web, f"Saved after {action}"), "removed ownership test card")


def pairing(web, database):
    with sqlite3.connect(database) as db:
        project, board = db.execute("SELECT project_id,id FROM boards").fetchone()
    invoke = helpers["native_invoke"]
    scope = invoke(web, "open_board", {"project": project, "board": board})["result"]["scope"]
    binding = invoke(web, "pair_client", {"scope": scope, "label": "Fixture pairing", "projectWide": False})["result"]
    return project, board, binding["id"]


def paired_edit(helper, database, board, binding, node):
    with sqlite3.connect(database) as db:
        revision = db.execute("SELECT semantic_revision FROM boards WHERE id=?", (board,)).fetchone()[0]
    operation = {"id": str(uuid4()), "expectedRevision": revision, "changes": [{"type": "setNode", "node": node}]}
    messages = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25",
            "capabilities": {}, "clientInfo": {"name": "raqsh-native-test", "version": "1"}}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/call", "params": {"name": "board_apply",
            "arguments": {"boardId": board, "operation": operation}}},
    ]
    with subprocess.Popen([helper.resolve(), "serve", "--pairing", binding], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, bufsize=0) as process:
        for message in messages:
            process.stdin.write(json.dumps({"jsonrpc": "2.0", **message}).encode() + b"\n")
            if "id" not in message:
                continue
            assert select.select([process.stdout], [], [], 10)[0], f"MCP reply for {message['method']}"
            response = json.loads(process.stdout.readline())
            assert response.get("id") == message["id"] and "error" not in response, response
            assert not response["result"].get("isError"), response
    return revision + 1


def edits(web, root, helper):
    lose_reply(web, "apply_operation")
    helpers["add"](web, "Saved despite the lost reply")
    wait_for_lost(web)
    helpers["button"](web, "Dismiss card change")
    wait_until(lambda: web.evaluate('return !!document.querySelector("[data-card-id]");'), "reconciled card")
    database = root / "data/dev.local.raqsh/library/boards.sqlite3"
    _, board, binding = pairing(web, database)
    with sqlite3.connect(database) as db:
        card = json.loads(db.execute("SELECT body FROM nodes").fetchone()[0])

    web.evaluate("""
        const transfer = new DataTransfer();
        transfer.items.add(new File([
          '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="blue"/></svg>'
        ], 'mixed.svg', {type: 'image/svg+xml'}));
        document.querySelector('canvas.interactive').dispatchEvent(new DragEvent('drop', {
            dataTransfer: transfer, bubbles: true, clientX: 665, clientY: 400, cancelable: true,
        }));
    """)
    editing["checkpoint"](root, lambda scene: len(scene["files"]) == 1)
    web.evaluate('document.querySelector(".excalidraw").focus();')
    editing["key"](web, "a", editing["CONTROL"])
    wait_until(lambda: web.evaluate('return document.body.innerText.includes("2 objects selected");'), "mixed selection")
    lose_reply(web, "apply_operation")
    editing["key"](web, editing["DELETE"])
    wait_for_lost(web)

    def saved(cards, files):
        with sqlite3.connect(database) as db:
            count, payload = db.execute("SELECT (SELECT count(*) FROM nodes), drawing FROM boards").fetchone()
        return count == cards and len(json.loads(payload)["excalidraw"]["files"]) == files

    assert saved(0, 0), "Both halves must commit before the reply"
    helpers["button"](web, "Retry card change")
    wait_until(lambda: web.evaluate('return !document.querySelector("[data-history=undo]").disabled;'), "mixed receipt replay")
    unrelated = {**card, "id": str(uuid4()), "title": "Unrelated paired card", "revision": 0}
    helpers["revision"](web, paired_edit(helper, database, board, binding, unrelated))
    web.click('[data-history="undo"]')
    wait_until(lambda: saved(2, 1), "mixed undo after unrelated edit")
    wait_until(lambda: web.evaluate('return !document.querySelector("[data-history=redo]").disabled;'), "redo enabled")
    helpers["revision"](web, paired_edit(helper, database, board, binding, {**unrelated, "title": "Renamed paired card"}))
    web.click('[data-history="redo"]')
    wait_until(lambda: saved(1, 0), "mixed redo after unrelated edit")
    web.click('[data-history="undo"]')
    wait_until(lambda: saved(2, 1), "repeat mixed undo")
    helpers["revision"](web, paired_edit(helper, database, board, binding, {**card, "title": "Paired rename"}))
    wait_until(lambda: web.evaluate('return document.querySelector("[data-history=redo]").disabled;'), "overlapping edit invalidated whole mixed redo")
    assert saved(2, 1)

    web.evaluate('document.querySelector(".excalidraw").focus();')
    editing["key"](web, "a", editing["CONTROL"])
    wait_until(lambda: web.evaluate('return document.body.innerText.includes("3 objects selected");'), "new mixed selection")
    editing["key"](web, editing["DELETE"])
    wait_until(lambda: saved(0, 0), "new mixed deletion")
    helpers["revision"](web, paired_edit(helper, database, board, binding, {**card, "title": "Paired restore"}))
    wait_until(lambda: web.evaluate('return document.querySelector("[data-history=undo]").disabled;'), "overlapping edit invalidated whole mixed undo")
    assert saved(1, 0)


def exports(web, root, helper):
    database = root / "data/dev.local.raqsh/library/boards.sqlite3"
    _, board, binding = pairing(web, database)
    with sqlite3.connect(database) as db:
        card = json.loads(db.execute("SELECT body FROM nodes WHERE json_extract(body, '$.title') = 'Paired restore'").fetchone()[0])
        revision = db.execute("SELECT semantic_revision FROM boards").fetchone()[0]
    web.evaluate("""
        const underlying = window.fetch;
        const after = arguments[0];
        window.fetch = function(url, options) {
            if (String(url).endsWith('/export_board')) {
                window.capturedBoard = true;
                return Promise.resolve(new Response('false', { headers: { 'Tauri-Response': 'ok' } }));
            }
            if (String(url).endsWith('/export_preview')) {
                if (new Headers(options.headers).get('x-board-image') === 'png') {
                    return new Response(options.body).arrayBuffer().then(value => {
                        window.capturedPng = [...new Uint8Array(value, 0, 8)];
                        return new Response('false', { headers: { 'Tauri-Response': 'ok' } });
                    });
                }
                return new Response(options.body).text().then(value => {
                    window.capturedSvg = value;
                    return new Response('false', { headers: { 'Tauri-Response': 'ok' } });
                });
            }
            const pending = underlying.apply(this, arguments);
            if (!String(url).endsWith('/board_deltas')) return pending;
            return pending.then(async reply => {
                if ((await reply.clone().json()).revision <= after) return reply;
                return new Promise(resolve => { window.releaseDelta = () => resolve(reply); });
            });
        };
    """, revision)
    current = paired_edit(helper, database, board, binding, {**card, "title": "Current stored title"})
    wait_until(lambda: web.evaluate('return !!window.releaseDelta;'), "paired delta held before rendering")
    open_disclosure(web, ".board-header")
    open_disclosure(web, ".export-menu")
    helpers["button"](web, "SVG…")
    svg = wait_until(lambda: web.evaluate('return window.capturedSvg;'), "SVG generated during paired sync")
    assert "Current stored title" in svg and "Paired restore" not in svg
    helpers["button"](web, "PNG…")
    png = wait_until(lambda: web.evaluate('return window.capturedPng;'), "PNG generated during paired sync")
    assert png == [137, 80, 78, 71, 13, 10, 26, 10]
    web.evaluate('window.releaseDelta(); window.capturedSvg = window.capturedPng = null;')
    helpers["revision"](web, current)
    open_disclosure(web, ".board-header")
    helpers["button"](web, "Add card")
    web.evaluate("""
        const input = document.querySelector('.lean-edit [name="title"]');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "Unsaved draft");
        input.dispatchEvent(new Event("input", { bubbles: true }));
    """)
    web.evaluate('document.querySelectorAll(".export-menu button").forEach(button => button.click());')
    wait_until(lambda: web.evaluate('return document.body.innerText.includes("Save or cancel the open edit before exporting.");'), "dirty draft prevents export")
    assert not web.evaluate('return window.capturedSvg || window.capturedPng || window.capturedBoard;')
    helpers["button"](web, "Cancel")


def pairing_cleanup(web, root):
    library = root / "data/dev.local.raqsh/library"
    with sqlite3.connect(library / "boards.sqlite3") as db:
        project, board = db.execute("SELECT project_id,id FROM boards").fetchone()
    invoke = helpers["native_invoke"]
    opened = invoke(web, "open_board", {"project": project, "board": board})["result"]
    binding = invoke(web, "pair_client", {"scope": opened["scope"], "label": "Fixture pairing",
                                         "projectWide": False, "provider": "codex"})["result"]
    credential = library / "pairings" / f'{binding["id"]}.json'
    marker = credential.with_suffix(".codex")
    assert credential.is_file()
    assert marker.is_file()
    close_board(web)
    wait_until(lambda: web.evaluate('return !!document.querySelector(".library .board-link");'), "closed paired board")
    assert "result" in invoke(web, "delete_board", {"project": project, "board": board})
    wait_until(lambda: not credential.exists(), "removed pairing credential")
    wait_until(lambda: (root / "cleanup-started").exists(), "delayed provider cleanup")
    other = invoke(web, "create_board", {"project": project, "title": "During cleanup"})["result"]
    scope = invoke(web, "open_board", {"project": project, "board": other["id"]})["result"]["scope"]
    assert "result" in invoke(web, "pair_client", {"scope": scope, "label": "Independent pairing",
                                                  "projectWide": False, "provider": "claude"})
    assert marker.exists(), "the second provider paired before the first finished cleanup"
    (root / "cleanup-finish").touch()
    wait_until(lambda: invoke(web, "pairing_cleanup_warning", {}).get("result"), "visible background warning")
    assert marker.exists()
    (root / "cleanup-allow").touch()
    assert "result" in invoke(web, "retry_pairing_cleanup", {})
    wait_until(lambda: not marker.exists() and not invoke(web, "pairing_cleanup_warning", {}).get("result"),
               "retry cleared provider marker and warning")


def fixture_providers(root):
    bin_dir = root / "bin"
    bin_dir.mkdir()
    codex = bin_dir / "codex"
    codex.write_text("""#!/bin/sh
case "$1:$2" in
    mcp:add) exit 0 ;;
    mcp:remove)
        touch "$RAQSH_RECOVERY_FIXTURE/cleanup-started"
        until [ -f "$RAQSH_RECOVERY_FIXTURE/cleanup-finish" ]; do sleep 0.05; done
        test -f "$RAQSH_RECOVERY_FIXTURE/cleanup-allow" ;;
    *) exit 1 ;;
esac
""")
    claude = bin_dir / "claude"
    claude.write_text('#!/bin/sh\ntest "$1:$2" = mcp:add-json\n')
    for binary in (codex, claude):
        binary.chmod(0o700)
    return patch.dict(os.environ, {"RAQSH_RECOVERY_FIXTURE": str(root), "PATH": f"{bin_dir}:{os.environ['PATH']}"})


def reject_unisolated_fixture(binary):
    with isolated_library() as root:
        env = dict(os.environ)
        del env["RAQSH_BENCH_PROJECT"]
        result = subprocess.run([binary.resolve(), "--fixture=empty"], env=env, capture_output=True, timeout=10)
        assert result.returncode and b"private temporary profile" in result.stderr, result.stderr
        assert not (root / "data").exists()
        assert not list((root / "runtime").iterdir())
        (root / "data").symlink_to(root / "worktree", target_is_directory=True)
        result = subprocess.run([binary.resolve(), "--fixture=empty"], capture_output=True, timeout=10)
        assert result.returncode and b"private temporary profile" in result.stderr, result.stderr
        assert not list((root / "worktree").iterdir())
        assert not list((root / "runtime").iterdir())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    reject_unisolated_fixture(args.binary)
    with isolated_library() as root, fixture_providers(root), webdriver() as (launch, _):
        with launch(args.binary, ("--fixture=empty",)) as web:
            ownership(web)
            edits(web, root, args.binary.with_name("raqsh-mcp"))
            exports(web, root, args.binary.with_name("raqsh-mcp"))
            pairing_cleanup(web, root)
    print("Native fixture isolation, ownership recovery, paired mixed undo and redo, current exports, and pairing cleanup passed.")


if __name__ == "__main__":
    main()
