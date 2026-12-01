# Raqsh

[![Latest release](https://img.shields.io/github/v/release/MohamedElashri/raqsh)](https://github.com/MohamedElashri/raqsh/releases/latest)
[![CI status on main](https://github.com/MohamedElashri/raqsh/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/MohamedElashri/raqsh/actions/workflows/ci.yml)

Raqsh is a local-first whiteboard for planning software work on macOS and Linux. Open a project folder, sketch a change, and share the plan with a coding agent when you need one.

<table>
  <tr>
    <td width="50%"><img src="docs/images/board.png" alt="Raqsh canvas with task cards, dependencies, and handwritten notes" width="512"></td>
    <td width="50%"><img src="docs/images/agents.png" alt="Raqsh agent panel showing a paired client and board feedback" width="512"></td>
  </tr>
</table>

## Editions

- **Noncommercial edition.** Free for personal use and other uses permitted by the public licence. [Download the free edition](https://github.com/MohamedElashri/raqsh/releases/latest)
- **Commercial edition.** **$10 USD once per person** for use on up to five computers they own, across macOS and Linux. Each user needs their own licence. [Coming to Ko-fi](https://melashri.net/raqsh/#licensing)

Both editions include the same features. [Installation and system requirements](https://melashri.net/raqsh/#download) · [Install on Linux without sudo](docs/linux-install.md)

For volume licensing, email [mail@elashri.com](mailto:mail@elashri.com).

## Features

- Draw and write on an Excalidraw canvas. Turn ideas into task cards, link dependencies, and track progress.
- Pair Codex, Claude Code, or another MCP client to share board context and send feedback from the canvas. [Supported clients and setup](docs/development.md#coding-harnesses)
- Work offline with boards stored on your device. Export a portable board file, PNG, or SVG.
- Use the quick tour to practise linking cards, updating progress, and sending agent feedback. Adjust the theme, interface font, and text size in Settings. [New in v0.3.0](docs/releases/v0.3.0.md)

[Build from source](docs/development.md) · [Report a bug](https://github.com/MohamedElashri/raqsh/issues/new) · [Contribute](https://github.com/MohamedElashri/raqsh/compare) · [Leave a tip on Ko-fi](https://ko-fi.com/melashri)

## Build from source

Use Meson 1.3+, Ninja, the pinned Node, pnpm and Rust versions, and the
[Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
meson setup build-meson
meson compile -C build-meson setup
meson compile -C build-meson
meson test -C build-meson --print-errorlogs
```

The desktop app and `raqsh-mcp` share the Cargo output directory at
`build-meson/cargo-target/`. Use the `dev` target for live reload, `frontend` for
the web assets, or `bundle` to make local packages with the helper included.
Use `-Dbuildtype=debug` to retain full debug symbols.

## LICENCE

The public source and downloads are covered by the PolyForm Noncommercial License 1.0.0. Commercial use outside its permissions requires a separate licence. [Read the licence](LICENSE) · [End User Licence Agreement](https://melashri.net/raqsh/eula/)
