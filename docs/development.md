# Development and release

Use the Node version in `.node-version`, the pnpm version in `package.json`, and the Rust toolchain in `rust-toolchain.toml`. On macOS, install the Xcode Command Line Tools and Python 3.11 or newer. On Ubuntu, install the native packages listed in the CI workflow.

```sh
pnpm install --frozen-lockfile
pnpm test:unit
pnpm desktop:dev
```

## Import a GitHub issue

Install GitHub CLI and sign in with `gh auth login`. In **New from task**, expand **Load a GitHub issue**, paste the issue URL, and choose **Load issue**. **Use issue** fills the title and brief. If the issue has checkboxes, choose **From checklist** to create editable cards. For a long issue, edit the brief to keep the relevant excerpt. Its GitHub source link stays in the resulting Task brief card.

Run `python3 bench/scripts/linux-github-issue.py target/release/raqsh` to exercise the import and its recovery paths with a disposable CLI fixture.

## Reuse board templates

In the project library, open **Templates → Template examples** or import a `.raqsh-template` file. Try [Bug triage](../examples/board-templates/bug-triage.raqsh-template), [Feature delivery](../examples/board-templates/feature-delivery.raqsh-template), or [Release verification](../examples/board-templates/release-verification.raqsh-template).

Select a saved template and choose **Edit template** to change its name, card text, or priorities. To change the structure or layout, create a board from the template, edit it on the canvas, then choose **Save as template → Update a saved template** from the board menu. Changes apply to future boards created from that template.

## Coding harnesses

Choose a client under **Agents** and approve a pairing. For manual setup, merge the generated entry into the file shown in the panel, preserve existing entries, and follow the client's approval flow. Keep generated entries local to your machine. After revoking a manual pairing in Raqsh, remove its named entry from the client's config. Raqsh removes registrations it installed automatically when the client's removal command succeeds.

Each client uses the same local stdio helper. The portable feedback workflow requires the agent to read, acknowledge, and respond using the board tools. For clients without a named profile, choose **Other MCP client** for a generic snippet.

| Client | Setup | Linux evidence |
| --- | --- | --- |
| Codex | Automatic | Existing real model proof |
| Claude Code | Automatic | Existing registration and connection proof |
| OpenCode | Project config for v2 | v2.3.2 connected over stdio |
| Pi | Automatic with Pi 1.6.0 or later. Manual project config is also available for an existing pairing | v1.6.0 discovered all nine tools and removed the registration on revoke |
| GitHub Copilot CLI | Project MCP config | Config generation tested |
| Cursor Agent CLI | Project MCP config and server approval | Config generation tested |
| Google Antigravity CLI | Workspace or user MCP config | v1.5.12 listed the user config entry |
| Cline CLI | User MCP config | Config generation tested |
| Qwen Code | Project settings | Config generation tested |
| Kiro CLI | Workspace MCP config | Config generation tested |
| Goose CLI | Stdio extension config | Config generation tested |
| Amp CLI | Workspace settings and server approval | Config generation tested |

### Raqsh skill

The optional [Raqsh skill](../skills/raqsh-board/SKILL.md) gives paired agents guidance on board selection, writes, and feedback. In **Agents**, choose a client and open **Raqsh skill** to install the file in the active project. The paths are relative to the project root.

| Clients | Skill path |
| --- | --- |
| Codex, OpenCode, Pi, Copilot CLI, Cursor, Antigravity, Qwen Code, Amp | `.agents/skills/raqsh-board/SKILL.md` |
| Claude Code | `.claude/skills/raqsh-board/SKILL.md` |
| Kiro CLI | `.kiro/skills/raqsh-board/SKILL.md` |

For other clients, choose **Save SKILL.md** and place the file in a directory named `raqsh-board` under the client’s skill folder. Restart the client from the project after installation. Remove the skill file to uninstall it. Pairings are managed separately in Agents.

### Maintaining profiles

The profile modules live in `crates/harnesses/src/`. For a new client, add its module with a stable ID and include it in `REGISTRY` in `lib.rs`. Change the client's module to update detection, registration, setup instructions or removal commands. Set its registry flag to `false` to hide it from the desktop and disable its named format in `raqsh-mcp setup` and `probe`. Keep the adapter registered so Raqsh can still revoke existing pairings and remove past automatic registrations.

`raqsh-mcp setup --pairing UUID --format PROFILE` prints a snippet. `raqsh-mcp probe --pairing UUID --format PROFILE` checks the authenticated Raqsh session. Use the client's MCP tooling to verify discovery and run a real model turn against a disposable board to verify the feedback workflow.

On Linux, with `tauri-driver`, `WebKitWebDriver`, and the relevant CLIs installed, run the native setup check after building the desktop and helper together.

```sh
python3 bench/scripts/linux-harnesses.py target/release/raqsh target/release/raqsh-mcp opencode pi antigravity
```

## macOS

Run the native WebKit, MCP, stress, and signed updater tests from a logged-in desktop session. The updater test uses a disposable bundle and a loopback release server.

```sh
pnpm test:macos
pnpm test:macos --stress-only
pnpm desktop:build
APPLE_SIGNING_IDENTITY=- pnpm desktop:bundle --bundles app
codesign --verify --deep --strict target/release/bundle/macos/Raqsh.app
open target/release/bundle/macos/Raqsh.app
```

The stress test reports the median time for 160 eraser moves on a 500-card, 2,000-stroke board.

With the provider CLIs installed and authenticated, run the model-backed tests below. Each test registers the bundled helper in a disposable client profile and verifies that a real model turn updates a synthetic board. The update must survive reopening.

```sh
pnpm test:macos --provider codex
pnpm test:macos --provider claude-code
```

The **CI** workflow builds on Linux and macOS. To run model-backed tests on GitHub, set `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` as repository secrets and dispatch **CI** with `providers` enabled.

## Linux editor verification

With `tauri-driver` and `WebKitWebDriver` installed, run the editing check from a logged-in Linux desktop session.

```sh
pnpm desktop:build
python3 bench/scripts/linux-editing.py target/release/raqsh
python3 bench/scripts/linux-recovery.py target/release/raqsh
```

The checks use disposable boards and exercise keyboard shortcuts, grouped pointer gestures, drawing edits, unified history, and reopening the saved board. The recovery check drops desktop replies to exercise board ownership, edit reconciliation, and mixed graph and drawing undo and redo.

Run `python3 bench/scripts/linux-preferences.py target/release/raqsh` to verify first launch, reopening the tour, switching the board theme, and recovering from a settings write failure. Both checks use isolated local data.

## Releases and updates

1. Enable immutable releases in the repository settings. Protect `main` and release tags matching `v*`, including tag creation, updates and deletion. Limit the `release-signing` and `release-publishing` environments to `main` and require separate approvals.
2. Keep the private updater key and optional password in `release-signing` as `RAQSH_RELEASE_SIGNING_KEY` and `RAQSH_RELEASE_SIGNING_PASSWORD`. Release builds, the installer and Pages use the [public key checked into the repository](../site/static/keys/raqsh-minisign.pub). Set `RAQSH_RELEASE_POLICY_READ_TOKEN` in `release-publishing` to a repository-scoped token with Administration and Actions read permission. The promotion job uses it to check repository and environment protections. The workflow token performs the publication.
3. Use a fresh `vMAJOR.MINOR.PATCH` tag on `main` matching `apps/desktop/src-tauri/Cargo.toml`. Use v0.3.1 or later for the signed installer contract. Dispatch **Release** from `main`. The workflow signs the approved build outputs, creates a draft and verifies the uploaded asset digests. Dispatch **Publish release** with the verified draft tag. Its separate `release-publishing` approval precedes signature, tag and uploaded digest checks and promotion to the stable channel. The macOS bundle uses ad hoc signing. [First launch on macOS](https://melashri.net/raqsh/#macos-first-launch)
4. Run **Publish website** from `main` after publication. Pages verifies the immutable release and pins all download links to that tag. A failed check leaves the previous deployment live.

Release builds embed the updater public key. The app verifies the version-bound package signature and the signed release metadata, checks the library schema and refreshes the available release before installation. On Linux, installed DEB and RPM packages request system authorization once and apply the update through APT or DNF. Use the signed installer from a terminal when a system authorization agent is unavailable. Local builds without the updater key show version information in About.

Key rotation requires a verified manual upgrade. Current installations trust the key they shipped with. Update the pinned key, signer secret, verification instructions, and published fingerprint together. Announce the replacement and its fingerprint through a channel users already trust independently of the affected releases. Preserve prior immutable releases for version-specific verification.

The Linux user archive reuses the matching DEB's executable, helper, icons and notices. After `pnpm desktop:build` and `pnpm desktop:bundle --bundles deb,rpm`, run the shared packager for either edition.

```sh
bash scripts/bundle-linux-user.sh path/to/package.deb raqsh-linux-x86_64.tar.gz
```

Include the archive in the signed manifest. The public `install.sh` defaults to the user archive on Linux, and `--system` selects APT or DNF. User installations update by replacing the archive contents, with the executable and MCP helper kept at the same paths. [User installation and upgrade instructions](linux-install.md)

## Board library upgrades and history

The v4 database migration saves `boards.pre-v4.sqlite3` in the private library before changing the schema. To restore it, close Raqsh, keep a separate copy of the active database, and copy the backup into place as `boards.sqlite3` with mode `0600`. The app upgrades the restored file on the next launch. Keep the backup private because it contains the earlier board contents and history.

Each board keeps up to 256 operation receipts and 16 MiB of receipt payloads. Recent retries return their saved receipts. Once a receipt expires, the old expected revision prevents the same request from committing again. The desktop replaces an expired delta cursor with a semantic snapshot. MCP clients receiving `snapshot_required` read node and edge pages at one revision and then resume from that revision. Pairings created after the upgrade can read current data and revisions committed after approval. The board keeps the latest 512 responded or cancelled feedback items. Each pairing can have up to 128 open items per board, including acknowledged items awaiting a response. The board owner can cancel queued items and acknowledged items awaiting a response. Revoking a pairing cancels its open feedback.

The public release workflow and shell installer distribute the noncommercial edition. The build generates the edition label, license resource and updater configuration together from the edition selected in `branding/edition.json`. The commercial release uses the same app and package identities and delivers updates through Ko-fi.
