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
```

The check uses a disposable board and exercises keyboard shortcuts, grouped pointer gestures, drawing edits, unified history, and reopening the saved board.

Run `python3 bench/scripts/linux-preferences.py target/release/raqsh` to verify first launch, reopening the tour, switching the board theme, and recovering from a settings write failure. Both checks use isolated local data.

## Releases and updates

1. Generate a Tauri updater key outside the repository with `pnpm exec tauri signer generate --write-keys /path/to/raqsh-updater.key`. Store the private key securely. Set `TAURI_SIGNING_PRIVATE_KEY` and, if used, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` as GitHub repository secrets. Set the contents of the public key file as the `RAQSH_UPDATER_PUBLIC_KEY` repository variable. Keep the same updater key for future releases so installed versions can verify them.
2. Push a tag `vMAJOR.MINOR.PATCH` whose version matches `apps/desktop/src-tauri/Cargo.toml`, then dispatch **Release** with that tag. The macOS bundle uses ad hoc signing. [First launch on macOS](https://melashri.net/raqsh/#macos-first-launch)
3. Download the draft’s packages, verify `SHA256SUMS`, and smoke-test the installers. Publish the draft after those checks pass.

Release builds embed the updater public key. The workflow signs the macOS, Debian, and RPM update packages against the release version and publishes a `latest.json` manifest to GitHub Releases. The download and manifest must be publicly reachable by the app. On Linux, installation may request system authorization. Local builds without the updater key show version information in About.

The Linux user archive reuses the matching DEB's executable, helper, icons and notices. After `pnpm desktop:build` and `pnpm desktop:bundle --bundles deb,rpm`, run the shared packager.

```sh
bash scripts/bundle-linux-user.sh path/to/package.deb raqsh-linux-x86_64.tar.gz
```

Include the archive in the release checksums. The public `install.sh` defaults to the user archive on Linux, and `--system` selects APT or DNF. User installations update by replacing the archive contents, with the executable and MCP helper kept at the same paths. [User installation and upgrade instructions](linux-install.md)

### Trial and licence issuance

The managed build keeps one public installer and updater. The account starts a 28-day trial on its first successful sign-in from the app. One personal licence covers all computers used by that person. Each person needs their own licence. The service uses no device registration or limits. The desktop stores the signed grant and its account renewal credential in an owner-only file in its local library. Signed grants last up to seven days during the trial and 30 days after purchase. The desktop and MCP share the same edit check. Boards remain readable and exportable after expiry.

The ledger migration retains accounts, purchases, and the latest offline expiry per account for verified purchase recovery. It removes the former device registration, activation, and renewal challenge tables. Back up the ledger before migrating. Existing version 2 grants remain usable through their original expiry. Sign in once from the updated app to receive an account grant and restore automatic renewal.

Run the service tests with `pnpm --filter raqsh-licensing test`. They use a disposable ledger and loopback HTTP. The existing `pnpm test:unit` also runs them.

For native Linux QA with X11 and WebDriver, use a disposable Ed25519 signer and terms file. Start `node bench/scripts/managed-licence-fixture.mjs TEST_DIRECTORY 18347` with `signer.pem` in the directory. Build against `http://127.0.0.1:18347` using the fixture public key and explicit test terms file. Run `python3 bench/scripts/linux-managed-licence.py MANAGED_BINARY PREVIOUS_BINARY TEST_DIRECTORY FIXTURE_PID`. The fixture supplies a synthetic identity and a short offline lease for the expiry check.

#### Deploy the licence service with Docker

Run one instance with Docker Compose and a TLS reverse proxy on the same host. Compose uses a persistent SQLite volume and publishes the service on host loopback port 8342 by default. Proxy the canonical public HTTPS origin to this port and confirm `/health` through the proxy. Omit URL query strings, cookies and request or response bodies from proxy logs. Keep edge rate-limit data short-lived.

Keep the service port private and run only the licensing containers on this Docker network. Apply edge request limits to sign-in and renewal. For per-client limits in the app, set `RAQSH_TRUSTED_PROXY` to the direct proxy peer IP as seen by the container and have the proxy overwrite `X-Raqsh-Client-IP` with the verified client IP. With Nginx as the public edge, use `proxy_set_header X-Raqsh-Client-IP $remote_addr;`. Without a trusted peer configured, the app groups requests by their direct socket address. Restrict `/admin` and both admin auth routes to an operator network if available, and make sure the operator's browser can still reach the callback.

1. Copy `services/licensing/.env.example` to `services/licensing/.env` and set the deployment origin, secret directory, customer and administrator OpenID Connect settings. Set `RAQSH_KOFI_URL` together with the webhook configuration when checkout goes live.
2. Register two confidential OpenID Connect web clients with PKCE S256 and `client_secret_basic`. Register the customer callback at `${RAQSH_LICENCE_ORIGIN}/auth/callback` and return signed `email` and `email_verified` claims. Register the administrator callback at `${RAQSH_LICENCE_ORIGIN}/admin/auth/callback`, enforce MFA for that client, and set `RAQSH_ADMIN_REQUIRED_ACR` to the provider's MFA assurance value. The admin ID token must contain the matching signed `acr` and an `auth_time` within five minutes. Use the stable `sub` values issued to the admin client in the allowlist.
3. Put these five files in the configured secret directory outside the checkout. Give the container user (UID 1000 on a default Docker daemon) read access while restricting them to the service account. Compose bind-mounts file secrets with their host ownership and permissions. Back up the HMAC key securely, since changing it changes account identity mappings and invalidates desktop renewal credentials. Keep the Ed25519 signer separate from update and package signing keys. [Docker Compose file secrets](https://docs.docker.com/compose/how-tos/use-secrets/)

| File | Contents |
| --- | --- |
| `grant-signer.pem` | Ed25519 PKCS#8 private key in PEM format |
| `subject-key` | Stable 32-byte HMAC key in unpadded base64url format |
| `oidc-secret` | Customer OIDC client secret |
| `admin-oidc-secret` | Administrator OIDC client secret |
| `admin-subjects.json` | JSON array of allowed administrator subjects |

Start it from the repository root and open `/admin` at the configured HTTPS origin after the health check passes.

```sh
docker compose --env-file services/licensing/.env -f services/licensing/compose.yml up -d --build
```

#### Operate the admin panel

- The Ko-fi webhook records matching purchases automatically. For exceptions, verify the purchase and buyer in Ko-fi and record the transaction against their Raqsh account reference. Record a refund only after confirming it in Ko-fi or with the payment processor.
- Buyers who delete an account can sign in with their original identity and use **Recover a purchase** with the Ko-fi order reference. If that identity is unavailable or the ledger predates receipt recovery, verify the buyer and order independently. Delete the old account to end its renewals, then use **Recover a verified purchase** to move the order. The buyer can sign in immediately. Already issued offline grants run through their original expiry.
- Create a paid discount in Ko-fi and paste its checkout link into a Raqsh discount offer. Disable the Ko-fi code there when ending the promotion. Use the same percentage in both systems. [Ko-fi discount codes](https://help.ko-fi.com/hc/en-us/articles/4409343675025-Create-discount-codes-sales)
- Give each admin action a short reason without personal details. Store downloaded ledger snapshots privately.

#### Enable automatic Ko-fi checkout

1. Set `RAQSH_KOFI_URL` to the Raqsh Shop listing and `RAQSH_KOFI_PRODUCT_CODE` to its `direct_link_code`. The service grants one $10 USD licence per transaction for the configured product. Create discounted checkout links in Ko-fi and configure the same discount in Raqsh.
2. Copy the **Verification Token** from [Ko-fi Webhooks](https://ko-fi.com/manage/webhooks) into `kofi-webhook-token` in the private service secrets directory. Give only the licensing service read access. Add the Compose overlay when starting the service.

```sh
docker compose --env-file services/licensing/.env \
  -f services/licensing/compose.yml -f services/licensing/compose.kofi.yml up -d --build
```

Include `-f services/licensing/compose.s3.yml` if the deployment also runs scheduled backups.

3. Register the public HTTPS URL `${RAQSH_LICENCE_ORIGIN}/webhooks/kofi` in Ko-fi. Allow its form POST through the reverse proxy, limit the request body to 64 KiB, and leave bodies out of its logs. Keep Ko-fi's dashboard test events on staging.
4. Test a purchase through Raqsh's licence account before setting the public landing-page checkout values. The buyer starts a checkout, uses the same email in Ko-fi, and sees their licence update in the browser as soon as the matching notification is processed. Returning to the desktop triggers renewal for a signed-in trial user. Use **Renew licence** if the app still shows the trial. Test an approved discount and a refund, including the existing offline expiry rule.

The service keeps a keyed email fingerprint during sign-in and the two-hour checkout window. It retains a separate, order-specific fingerprint of the original account identity for paid receipt recovery. Orders without a match, mixed carts and inconsistent amounts go to the admin review list with their transaction ID and a reason. Ko-fi webhooks cover payments. Reconcile refunds and chargebacks in the admin panel. [Ko-fi webhook documentation](https://help.ko-fi.com/hc/en-us/articles/360004162298-Does-Ko-fi-have-an-API-or-webhook)

#### Back up the licence ledger to S3-compatible storage

Add `compose.s3.yml` to run the backup worker. It takes a consistent SQLite snapshot on startup and every hour by default. It removes sessions and pending desktop sign-ins from the copy and verifies SQLite integrity. Each upload uses HTTPS, a new object key, a `Content-MD5` transport check and a SHA-256 digest in object metadata for recovery. The worker mounts the ledger read-only and has its own credentials file.

1. Use a private bucket with encryption at rest. If the provider accepts an explicit SSE-S3 header, set `RAQSH_BACKUP_S3_ENCRYPTION=AES256` to request and verify it. Otherwise use the provider's bucket or storage encryption. Set an expiry for backup objects, for example 30 days, and cover noncurrent versions if versioning is enabled. Account records can remain in snapshots until that expiry.
2. Set `RAQSH_BACKUP_S3_ENDPOINT` to the provider's HTTPS S3 API base URL and set `RAQSH_BACKUP_S3_BUCKET`. Specify the provider's signing region with `RAQSH_BACKUP_S3_REGION` if it differs from `us-east-1`. Path-style URLs are the default. Set `RAQSH_BACKUP_S3_PATH_STYLE=0` for providers requiring bucket subdomains. For a private CA, mount the CA certificate into the backup worker and set `NODE_EXTRA_CA_CERTS` to its in-container path. Conditional writes prevent overwrites. If the provider rejects conditional PUT requests, set `RAQSH_BACKUP_S3_CONDITIONAL_WRITE=0` to rely on the random object keys.
3. Give the worker a dedicated key with only object-upload access under `RAQSH_BACKUP_S3_PREFIX` and give list and read permissions to a separate recovery identity. Store a JSON file with `accessKeyId`, `secretAccessKey` and an optional `sessionToken` outside the checkout. Set `RAQSH_BACKUP_S3_CREDENTIALS_FILE` to that path and make it readable only by the service account (UID 1000 on a default Docker daemon). Recreate the backup container after replacing the credentials file.
4. Start the deployment with both Compose files. Alert on `licensing-backup` health independently of the licensing service. After startup, the health check fails when there is no successful upload or the last success is older than twice the configured interval plus two minutes. An upload failure triggers a retry in 30 seconds, with backoff capped at the configured interval. Increase `RAQSH_BACKUP_TMPFS_SIZE` above the default 256 MiB if SQLite needs more space to compact the temporary copy.

```sh
docker compose --env-file services/licensing/.env \
  -f services/licensing/compose.yml -f services/licensing/compose.s3.yml up -d --build
```

For recovery, download a specific snapshot with the read-only identity and compare its `sha256` object metadata to the local bytes. The example uses the AWS CLI as an S3 client pointed at the configured endpoint and expects a recovery profile with the provider's credentials and addressing style. Verify the ledger before stopping the production service. Back up the grant signer and HMAC subject key separately. The SQLite snapshot contains neither key.

```sh
umask 077
expected=$(aws --endpoint-url "$endpoint" --region "$region" --profile raqsh-recovery s3api get-object \
  --bucket "$bucket" --key "$object_key" --query Metadata.sha256 --output text "$snapshot")
test "$expected" = "$(openssl dgst -sha256 -r "$snapshot" | cut -d ' ' -f 1)" &&
  node services/licensing/operator.mjs verify-backup "$snapshot"
```

For snapshots produced by the earlier worker, request the stored checksum with `--checksum-mode ENABLED --query ChecksumSHA256` and compare it to `openssl dgst -sha256 -binary "$snapshot" | openssl base64 -A`.

For a restore, block public traffic and stop `licensing` and `licensing-backup`. Preserve the old volume as a rollback copy. Copy the verified snapshot into the private volume with mode 0600 and owner UID 1000 and remove the superseded SQLite sidecars.

Before restarting, reconcile purchases, refunds and chargebacks since the snapshot using Ko-fi and the payment processor. Apply verified changes with the operator commands against the restored ledger. Queue any missing account for receipt-verified support recovery. If service retirement had already started, reapply retirement to a snapshot taken before it. With the original origin and keys, run `node services/licensing/operator.mjs prepare-restored-ledger`. This clears old sessions, pending checkouts and desktop renewal credentials. Confirm a known buyer can sign in and edit immediately, then reopen traffic and restart backups.

#### Retire the licence service

1. Publish a signed release that supports offline licence import for the current trusted grant signer. Announce the retirement date and how buyers can download and keep their offline licence and a compatible installer.
2. Close sales in Ko-fi and clear the website's `license_product`. Reconcile pending payments, refunds and disputes. Run `node services/licensing/operator.mjs retire-licence-service` against the reconciled ledger. This closes new account checkouts and enables offline downloads for verified paid accounts.
3. Keep sign-in, purchase recovery and downloads available through the announced transition. Test installing a downloaded licence on a fresh machine with the service unreachable. Offline licences keep editing available on compatible releases and should be kept private. Back up the retired ledger and keep receipt-based support available after shutdown.

#### Build and operate the trial release

1. Copy the approved **Managed releases** section of the [website EULA](../site/content/eula.md) into `branding/TRIAL-TERMS.txt` for the trial tag. The signed release publishes the exact bundled terms. Select that verified tag in `site/data/release.json`. Set `RAQSH_LICENCE_ORIGIN` and `RAQSH_GRANT_PUBLIC_KEYS` in the release workflow's repository variables. Copy the public key list from **Grant signing key** in the admin panel. For a local test build set `RAQSH_TRIAL_TERMS_FILE` explicitly. Only that test configuration accepts a literal loopback HTTP origin. `RAQSH_SOURCE_BUILD=1` selects the ordinary PolyForm source build for legacy regression tests.
2. In a managed build, open **Settings → About → Licence**, choose **Sign in**, and match the displayed code in the browser. Confirm the same account works on multiple installations and shares one trial deadline or paid licence. Verify that sign-out clears only that app's cached licence and that viewing and export remain available.
3. Exercise admin sign-in and the buyer flow on the deployed identity provider. Keep trust-key overlap during rotation and ship the new public key in a signed update before switching the service signer. Test backup recovery and service retirement before opening checkout.
4. Verify the buyer flow, signed update and downloaded packages on Linux and macOS. Verify Developer ID, notarization and first launch on the macOS download. Review the [website privacy notice](../site/content/privacy.md) against the production hosting regions, providers and retention settings. Keep live checkout links staged until the production identity, privacy, signing and buyer checks pass.
