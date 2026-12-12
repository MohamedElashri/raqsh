// Injected by the macOS live-test build into the real Tauri webview.
(() => {
  const title = "macOS live test (مراجعة)";
  const mode = window.__RAQSH_LIVE_MODE__;
  let refreshHeld = false;
  let releaseRefresh;
  if (mode === "sync-card") {
    const fetch = window.fetch.bind(window);
    const gate = new Promise((resolve) => { releaseRefresh = resolve; });
    // Keep the real IPC response pending in the webview until the shortcut is exercised.
    window.fetch = async (url, options) => {
      const response = await fetch(url, options);
      if (String(url).endsWith("/board_deltas") && !refreshHeld) {
        refreshHeld = true;
        await gate;
      }
      return response;
    };
  }
  const find = (selector) => document.querySelector(selector);
  const report = (event, details = {}) => {
    document.title = `raqsh-live:${JSON.stringify({ event, ...details })}`;
  };
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  async function waitFor(test, description, timeout = 10_000) {
    const deadline = performance.now() + timeout;
    do {
      const result = test();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (performance.now() < deadline);
    throw new Error(`Timed out waiting for ${description}. ${document.body.innerText.slice(0, 750)}`);
  }
  const button = (label) => [...document.querySelectorAll("button")].find((element) =>
    element.textContent.trim() === label && !element.disabled);
  const canvas = () => find("[data-board-surface] canvas.interactive");
  const toolSurface = () => find("[data-board-surface]");
  const frame = () => new Promise(requestAnimationFrame);
  function key(value, modifiers = {}) {
    const keyboardSurface = find("[data-board-surface] .excalidraw");
    keyboardSurface.focus();
    keyboardSurface.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true, ...modifiers }));
  }
  function pointer(type, x, y, modifiers = {}) {
    const bounds = canvas().getBoundingClientRect();
    canvas().dispatchEvent(new PointerEvent(type, {
      pointerId: 1, pointerType: "mouse", isPrimary: true, button: type === "pointermove" ? -1 : 0,
      buttons: type === "pointerup" ? 0 : 1, pressure: type === "pointerup" ? 0 : 0.5,
      clientX: bounds.left + x, clientY: bounds.top + y, bubbles: true, ...modifiers,
    }));
  }
  async function drag(start, end, release = true) {
    pointer("pointerdown", ...start);
    await frame();
    pointer("pointermove", ...end);
    await frame(); // Excalidraw processes drag movement on the next animation frame.
    if (release) pointer("pointerup", ...end);
  }
  const checkpoint = () => {
    const status = find("[data-drawing-save]").textContent;
    if (status.startsWith("Drawing save failed")) throw new Error(status);
    const match = status.match(/checkpoint (\d+)$/);
    return match && { revision: Number(match[1]) };
  };
  async function saveDrawing(action, description) {
    const { revision } = await waitFor(checkpoint, "the previous drawing checkpoint");
    await action();
    await waitFor(() => (checkpoint()?.revision ?? -1) > revision, description);
  }
  function painted(x, y, width = 3, height = 3) {
    const ratio = devicePixelRatio;
    const pixels = find("[data-board-surface] canvas.static").getContext("2d").getImageData(
      Math.round(x * ratio), Math.round(y * ratio), Math.ceil(width * ratio), Math.ceil(height * ratio),
    ).data;
    return pixels.some((value, index) => index % 4 === 3 && value > 0);
  }
  async function createCard() {
    key("n");
    const field = await waitFor(() => find('.lean-edit textarea[name="title"]'), "the N shortcut to open Add card");
    field.value = title;
    (await waitFor(() => button("Create card"), "the card form to become saveable")).click();
    return waitFor(() => find(".lean-card"), "the saved card");
  }

  async function checkDirectEditing(editor, first) {
    const cards = () => [...document.querySelectorAll(".lean-card")];
    const selected = () => cards().filter((card) => card.dataset.selected === "true");
    const revision = () => Number(editor.dataset.semanticRevision);
    const atRevision = (value) => waitFor(() => revision() === value, `board revision ${value}`);
    const click = async (x, y, modifiers) => {
      pointer("pointerdown", x, y, modifiers);
      await frame();
      pointer("pointerup", x, y, modifiers);
    };
    const save = (field) => field.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", metaKey: true, bubbles: true, cancelable: true,
    }));
    key("v");
    await waitFor(() => toolSurface().classList.contains("tool-select"), "the selection tool");
    key("n");
    const dialog = await waitFor(() => find('dialog[aria-label="Add card"][open]'), "Add card");
    const field = dialog.querySelector('[name="title"]');
    field.value = "Second card";
    dialog.querySelector('[name="x"]').value = "400";
    dialog.querySelector('[name="y"]').value = "130";
    let next = revision() + 1;
    await waitFor(() => button("Create card"), "the second card form to become saveable");
    save(field);
    await atRevision(next);
    const second = cards().find((item) => item !== first);
    check(second?.textContent.includes("Second card"), "Cmd+Enter must save the new card");

    await drag([55, 78], [650, 218]);
    await waitFor(() => selected().length === 2, "marquee selection of both cards");
    await click(450, 150, { shiftKey: true });
    await waitFor(() => selected().length === 1 && selected()[0] === first, "Shift-click to deselect one card");
    await click(450, 150, { shiftKey: true });
    await waitFor(() => selected().length === 2, "Shift-click to add the card back");

    await drag([110, 120], [145, 144], false);
    await waitFor(() => first.style.left === "105px" && second.style.left === "435px", "the drag preview");
    check(revision() === next, "Dragging must preview both positions before committing");
    pointer("pointerup", 145, 144);
    await atRevision(++next);
    key("ArrowRight", { shiftKey: true });
    await atRevision(++next);
    check(first.style.left === "110px" && second.style.left === "440px", "Shift+Arrow must nudge both cards");

    key("d", { metaKey: true });
    await atRevision(++next);
    check(cards().length === 4, "Cmd+D must duplicate both selected cards");
    key("Delete");
    await atRevision(++next);
    check(cards().length === 2, "Delete must remove the duplicated cards");
    key("z", { metaKey: true });
    await atRevision(++next);
    check(cards().length === 4, "Cmd+Z must restore both deleted cards");
    key("z", { metaKey: true, shiftKey: true });
    await atRevision(++next);
    check(cards().length === 2, "Cmd+Shift+Z must reapply the deletion");

    key("t");
    await waitFor(() => toolSurface().classList.contains("tool-text"), "the text tool");
    await saveDrawing(async () => {
      await click(80, 360);
      const text = await waitFor(() => find("textarea.excalidraw-wysiwyg"), "the native text editor");
      text.value = "مراجعة";
      text.dispatchEvent(new Event("input", { bubbles: true }));
      text.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    }, "the Arabic text checkpoint");

    find(".more-tools > summary").click();
    find('[data-tool="frame"]').click();
    await waitFor(() => toolSurface().classList.contains("tool-frame"), "the frame tool");
    await saveDrawing(() => drag([350, 345], [565, 530]), "the frame checkpoint");

    const transfer = new DataTransfer();
    transfer.items.add(new File([
      '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="36"><rect width="48" height="36" fill="red"/></svg>',
    ], "frame-image.svg", { type: "image/svg+xml" }));
    const bounds = canvas().getBoundingClientRect();
    await saveDrawing(() => canvas().dispatchEvent(new DragEvent("drop", {
      dataTransfer: transfer, bubbles: true, cancelable: true, clientX: bounds.left + 405, clientY: bounds.top + 420,
    })), "the framed image checkpoint");
  }

  async function pair(provider, name) {
    find(".lean-presence").click();
    const select = await waitFor(() => find(`.agent-panel [name="provider"] option[value="${provider}"]:enabled`)?.parentElement,
      "the requested MCP client");
    select.value = provider;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const placeholder = { codex: "Codex", claude: "Claude Code", generic: "Client name" }[provider];
    await waitFor(() => find('.agent-panel input[name="label"]')?.placeholder === placeholder, "the selected client to be applied");
    find('.agent-panel input[name="label"]').value = name;
    button("Approve pairing").click();
    if (provider !== "generic") {
      await waitFor(() => find('.agent-panel output[role="status"]')?.textContent.includes("registered"),
        "the provider to finish registering");
    }
    return waitFor(() => find('.agent-panel select[name="binding"]')?.value, "a pairing ID");
  }

  async function checkGuidedConfig(binding) {
    const option = find('.agent-panel select[name="provider"] option[value="opencode"]');
    if (!option) return;
    const picker = option.parentElement;
    picker.value = option.value;
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => find('.agent-panel input[name="label"]')?.placeholder === "OpenCode",
      "the OpenCode profile");
    button("MCP configuration").click();
    const text = await waitFor(() => find('.agent-panel textarea[aria-label="MCP configuration"]')?.value,
      "the OpenCode setup snippet");
    const [entry] = Object.values(JSON.parse(text).mcp.servers);
    check(entry.type === "local" && entry.command[0].endsWith("/raqsh-mcp") && entry.command.at(-1) === binding,
      "OpenCode must use the packaged stdio helper for the selected pairing");
    find(".agent-skill summary").click();
    check(find(".agent-skill code").textContent === ".agents/skills/raqsh-board/SKILL.md",
      "OpenCode must use the shared project skill directory");
    button("Install skill").click();
    await waitFor(() => find('.agent-panel [role="status"]')?.textContent.includes("Skill installed"),
      "the project skill to install");
    button("Install skill").click();
    await waitFor(() => find('.agent-panel [role="status"]')?.textContent.includes("was kept"),
      "a repeated install to preserve the existing skill");
    const cline = picker.querySelector('option[value="cline"]');
    if (cline) {
      picker.value = cline.value;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      await waitFor(() => find('.agent-panel input[name="label"]')?.placeholder === "Cline CLI", "the Cline profile");
      check(!find('.agent-panel textarea[aria-label="MCP configuration"]'),
        "Changing clients must hide the previous client's setup snippet");
      button("MCP configuration").click();
      const next = await waitFor(() => find('.agent-panel textarea[aria-label="MCP configuration"]')?.value,
        "the Cline setup snippet");
      const [server] = Object.values(JSON.parse(next).mcpServers);
      check(server.args.at(-1) === binding, "Cline must use the selected pairing");
    }
    button("MCP configuration").click();
    picker.value = "kiro";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => find(".agent-skill code")?.textContent === ".kiro/skills/raqsh-board/SKILL.md",
      "the Kiro project skill directory");
    button("Install skill").click();
    await waitFor(() => find('.agent-panel [role="alert"]')?.textContent.includes("Could not install"),
      "installation through a symlink to be rejected");
    picker.value = "generic";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    await waitFor(() => !find(".agent-skill code"), "the generic skill options");
    check(!button("Install skill") && button("Save SKILL.md"), "The generic profile must offer manual setup");
    find(".agent-skill summary").click();
  }

  async function checkAddCardDuringSync() {
    await waitFor(() => refreshHeld, "the initial board sync to reach the webview");
    key("n");
    const field = await waitFor(() => find('.lean-edit textarea[name="title"]'),
      "a single N press to open the draft during sync", 2000);
    field.value = "Draft while syncing";
    check(!button("Create card"), "The draft must wait for the current revision before saving");
    releaseRefresh();
    (await waitFor(() => button("Create card"), "the draft to become saveable after sync")).click();
    await waitFor(() => [...document.querySelectorAll(".lean-card")].some((item) => item.textContent === field.value),
      "the draft to appear on the board");
  }

  async function checkFeedbackHistory() {
    await pair("generic", "Feedback history test");
    const rows = () => [...document.querySelectorAll(".agent-panel ol li")];
    const items = () => rows().map((item) => item.querySelector("p").textContent);
    const queue = async (index) => {
      const text = `Feedback ${index}`;
      find('.agent-panel textarea[name="feedback"]').value = text;
      (await waitFor(() => button("Queue feedback"), "the feedback form")).click();
      await waitFor(() => items()[0] === text, "the latest feedback to appear");
    };
    for (let index = 1; index <= 21; index++) await queue(index);
    (await waitFor(() => button("Older feedback"), "the history button")).click();
    await waitFor(() => items().at(-1) === "Feedback 1", "the first item to load from history");
    await queue(22);
    const expected = Array.from({ length: 22 }, (_, i) => `Feedback ${22 - i}`);
    const missing = expected.filter((item) => !items().includes(item));
    check(items().join(",") === expected.join(","), `Refreshing loaded feedback lost or reordered rows. Missing: ${missing.join(", ")}`);
    const previous = await waitFor(() => rows().find((row) => row.querySelector("p").textContent === "Feedback 2"
      && row.querySelector("button:not(:disabled)")), "an older queued item to become actionable");
    previous.querySelector("button").click();
    await waitFor(() => previous.querySelector("small")?.textContent.includes("Cancelled"),
      "cancelling an older item to update it in place");
    check(items().join(",") === expected.join(","), "Cancelling an older item must keep the loaded history");
    check(!button("Older feedback"), "The history button must disappear after loading the oldest page");
  }

  async function run() {
    const started = performance.now();
    if (mode === "updater-reopened") {
      await waitFor(() => find('[data-editor-ready="true"]'), "the replacement editor");
      await waitFor(() => find(".lean-card")?.textContent === title, "the card saved before the update");
      report("pass", { mode });
      return;
    }
    if (mode === "about" || mode === "updater") {
      if (mode === "updater") {
        await waitFor(() => find('[data-editor-ready="true"]'), "the existing board fixture");
        await createCard();
        find(".board-header > summary").click();
      } else {
        (await waitFor(() => button("Skip tour"), "the first-run tour")).click();
      }
      (await waitFor(() => button("Settings"), "the Settings entry")).click();
      if (mode === "about") {
        const dark = await waitFor(() => find('input[name="appearance"][value="dark"]:enabled'), "the theme control");
        dark.click();
        await waitFor(() => document.documentElement.dataset.theme === "dark", "the dark appearance");
        find('input[name="appearance"][value="system"]').click();
        await frame();
        await waitFor(() => dark.closest("dialog").querySelector("[role=status]")?.textContent === "Saved on this device",
          "preferences to persist");
      }
      (await waitFor(() => button("About"), "the About entry")).click();
      await waitFor(() => find(".about-brand p")?.textContent.startsWith("Version "), "the local app version");
      const state = find(".about-updates [role=status]").textContent;
      const trial = !!find(".about-licence");
      const commercial = find(".about-brand .edition-label")?.textContent === "Commercial edition";
      check(commercial ? state.includes("Ko-fi order") && !button("Check for updates")
        : state.includes("signed release") || (state.includes("contacts GitHub when you check") && button("Check for updates")),
        "About must start in a manual or unavailable update state");
      if (mode === "updater") {
        report("updater-ready");
        const hold = () => new Promise((resolve) => setTimeout(resolve, 550));
        await hold();
        button("Check for updates").click();
        await waitFor(() => button("Download update"), "a newer signed release");
        await hold();
        button("Download update").click();
        await waitFor(() => find('.about-updates [role="alert"]'), "the corrupted package to be rejected");
        check(!button("Install update"), "A corrupted package must not be installable");
        button("Download update").click();
        await waitFor(() => button("Install update"), "a verified package");
        button("Discard download").click();
        await waitFor(() => button("Check for updates"), "the discarded package to clear");
        button("Check for updates").click();
        (await waitFor(() => button("Download update"), "the release after checking again")).click();
        await waitFor(() => button("Install update"), "the verified replacement download");
        report("updater-downloaded");
        await hold();
        button("Install update").click();
        await waitFor(() => button("Restart Raqsh"), "the install to complete");
        report("updater-installed");
        await hold();
        button("Restart Raqsh").click();
        return;
      }
      check(find(".about-credits").textContent.includes("Mohamed Elashri"), "About must credit the creator");
      const website = find('.about-project-links a[href="https://melashri.net/raqsh/"]');
      check(website, "About must link to the project website");
      const agreement = find('.about-license-summary a[href="https://melashri.net/raqsh/eula/"]');
      if (!trial) check(agreement?.textContent === "End User Licence Agreement", "About must link to the EULA");
      const license = find(".about-credits details");
      license.querySelector("summary").click();
      const licenseText = license.querySelector("pre").textContent;
      check(license.open && (trial ? !!licenseText.trim() : licenseText.includes(commercial ? "Raqsh Commercial License" : "## Distribution License")),
        "The bundled Raqsh license must open without a network request");
      if (commercial) {
        for (const command of ["check_update", "download_update", "discard_update", "install_update", "restart_updated"]) {
          const refused = await window.__TAURI_INTERNALS__.invoke(command)
            .then(() => false, (error) => String(error).includes("Ko-fi order"));
          check(refused, `${command} must refuse public updates in the commercial edition`);
        }
      } else if (trial) {
        await waitFor(() => find(".about-licence [role=status]")?.textContent.includes("28-day trial"), "the local trial status");
        check(find('.about-licence a[href="https://melashri.net/raqsh/#licensing"]'), "The trial must link to licensing");
      } else {
        check(find('.about-license-summary a[href="https://melashri.net/raqsh/#licensing"]'),
          "The noncommercial edition must link to licensing");
      }
      const rejected = await window.__TAURI_INTERNALS__.invoke("open_about_link", { url: "https://example.invalid/" })
        .then(() => false, (error) => String(error).includes("unavailable in About"));
      check(rejected, "The About opener must reject unrelated URLs");
      button("Done").click();
      await waitFor(() => !find("dialog[open]"), "Settings to close");
      report("pass", { mode });
      return;
    }
    const editor = await waitFor(() => find('[data-editor-ready="true"]'), "the first editor paint");
    if (mode === "sync-card" || mode === "feedback-history") {
      if (mode === "sync-card") await checkAddCardDuringSync();
      else await checkFeedbackHistory();
      report("pass", { mode });
      return;
    }
    if (mode.startsWith("screenshot")) {
      if (mode === "screenshot-agents") {
        await pair("generic", "Codex");
        find('.agent-panel textarea[name="feedback"]').value = "Check the welcome screen at narrow widths before review.";
        button("Queue feedback").click();
        await waitFor(() => find(".agent-panel ol li"), "the demo feedback");
      }
      await document.fonts.ready;
      await new Promise(requestAnimationFrame);
      report("screenshot", { mode });
      return;
    }
    check(canvas().width === Math.round(canvas().clientWidth * devicePixelRatio), "Canvas backing width must match the device scale");
    if (mode === "legacy") {
      await document.fonts.ready;
      const metrics = document.createElement("canvas").getContext("2d");
      metrics.font = "17px Excalifont";
      const end = 69 + metrics.measureText("ONBOARDING REFRESH").width;
      await waitFor(() => painted(end - 9, 78, 12, 23), "the end of the legacy label to render");
      check(painted(268, 105, 9, 9), "The last segment of the legacy stroke must render");
      check(checkpoint()?.revision === 0, "Opening a legacy scene must leave its drawing checkpoint intact");
      report("pass", { mode });
      return;
    }
    if (mode === "reopen" || mode === "reopen-edits") {
      check(find(".lean-card")?.textContent.includes(title), "The card title did not survive reopening");
      check(find(".lean-card").dataset.status === "done", "The MCP status did not survive reopening");
      check(painted(120, 224), "The drawing did not survive reopening");
      if (mode === "reopen-edits") {
        const cards = [...document.querySelectorAll(".lean-card")];
        check(cards.length === 2 && cards[0].style.left === "110px" && cards[1].style.left === "440px",
          "The edited card positions did not survive reopening");
      }
      report("pass", { mode });
      return;
    }

    // Synthetic pointer events cannot acquire the OS's pointer capture.
    canvas().setPointerCapture = () => {};
    if (mode === "stress") {
      const initialPaintMs = performance.now() - started;
      check(editor.dataset.initialElements === "3500", "The stress fixture did not load in full");
      key("e");
      await waitFor(() => toolSurface().classList.contains("tool-eraser"), "the eraser tool");
      const eraserBatchesMs = [];
      pointer("pointerdown", 32, 160);
      for (let batch = 0; batch < 9; batch++) {
        const start = performance.now();
        for (let move = 0; move < 160; move++) pointer("pointermove", 32, 160 + move);
        if (batch > 0) eraserBatchesMs.push(performance.now() - start);
        await new Promise(requestAnimationFrame);
      }
      pointer("pointerup", 32, 320);
      await frame();
      check(find('[data-history="undo"]').disabled, "The off-stroke eraser moves changed the drawing");
      check(painted(96, 182), "Expected the first fixture stroke to be visible");
      await saveDrawing(async () => {
        pointer("pointerdown", 96, 183);
        await frame();
        pointer("pointerup", 96, 183);
      }, "the erased stroke checkpoint");
      await waitFor(() => !painted(96, 182), "the first stroke to be erased");
      const undo = await waitFor(() => {
        const control = find('[data-history="undo"]');
        return !control.disabled && control;
      }, "Undo to become available after erasing");
      await saveDrawing(() => undo.click(), "the restored stroke checkpoint");
      await waitFor(() => painted(96, 182), "undo to restore the erased stroke");
      report("pass", { mode, initialPaintMs, eraserBatchesMs, movesPerBatch: 160 });
      return;
    }

    check(toolSurface().contains(document.activeElement), "The board must have keyboard focus when it opens");
    key("F1");
    await waitFor(() => find('dialog[aria-label="Board shortcuts"][open]'), "F1 to show keyboard shortcuts");
    button("Close shortcuts").click();
    await waitFor(() => !find("dialog[open]"), "the shortcuts dialog to close");
    await createCard();
    key("z", { metaKey: true });
    await waitFor(() => !find(".lean-card"), "Cmd+Z to undo the card");
    const card = await createCard();
    const binding = await pair(window.__RAQSH_LIVE_PROVIDER__, "macOS live test");
    if (mode === "edit") await checkGuidedConfig(binding);
    report("paired", { binding, task: card.dataset.cardId, revision: Number(editor.dataset.semanticRevision) });
    await waitFor(() => find(".lean-card")?.dataset.status === "done", "the status update from the MCP process",
      mode === "provider" ? 120_000 : 10_000);

    key("p");
    await waitFor(() => toolSurface().classList.contains("tool-pen"), "the drawing tool");
    await saveDrawing(() => drag([60, 225], [180, 225]), "the pen stroke checkpoint");
    await waitFor(() => painted(120, 224), "the stroke to be painted");
    await saveDrawing(() => key("z", { metaKey: true }), "the undone stroke checkpoint");
    await waitFor(() => !painted(120, 224), "Cmd+Z to undo the stroke");
    await saveDrawing(() => key("z", { metaKey: true, shiftKey: true }), "the restored stroke checkpoint");
    await waitFor(() => painted(120, 224), "redo to restore the stroke");
    if (mode === "edit") {
      find(".agent-panel header button").click();
      await checkDirectEditing(editor, card);
    }
    report("pass", { mode });
  }
  document.addEventListener("DOMContentLoaded", () => {
    run().catch((error) => report("fail", { message: String(error) }));
  }, { once: true });
})();
