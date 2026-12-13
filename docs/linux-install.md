# Install Raqsh on Linux without sudo

Raqsh’s user archive is for x86-64 Linux. The machine needs the system GTK 3 and WebKitGTK 4.1 runtime libraries. The shell installer uses Minisign to verify releases. Raqsh’s board data stays in your normal app data directory across install methods.

## Install for your user

Packaged downloads will be available at launch. You can [build from source](development.md) while you wait. [Release status](https://melashri.net/raqsh/#download)

Use the signed installer from a release tagged `vMMYYYYNN`. If you are upgrading from v0.2.3 or another older release, close Raqsh and use the new installer once. The existing app updater expects the old tag format. Download `install.sh`, `SHA256SUMS`, and `SHA256SUMS.minisig` from the same release. Get the [project Minisign key](https://melashri.net/raqsh/keys/raqsh-minisign.pub) from the project website or [the version-controlled key file](../site/static/keys/raqsh-minisign.pub). Its SHA-256 fingerprint, including the final newline, is `23a64998ec4e4026062e8170255d5f02fa6ce59679bf52ed66fdf6db6bb0fb4c`. Compare it with a copy you already trust if you have one. [GitHub releases](https://github.com/MohamedElashri/raqsh/releases)

```sh
RAQSH_TRUSTED_KEY=$(cat raqsh-minisign.pub)
minisign -Vm SHA256SUMS -x SHA256SUMS.minisig -P "$RAQSH_TRUSTED_KEY" &&
  awk '$2 == "install.sh"' SHA256SUMS | sha256sum --strict --check &&
  sh ./install.sh
```

The installer puts the app and MCP helper in `~/.local/opt/raqsh`, links `~/.local/bin/raqsh`, and adds an app menu entry. Run `sh ./install.sh --system` to install a verified DEB or RPM through your system package manager.

## Install from a downloaded release

Put the Linux `.tar.gz`, `RELEASE-METADATA`, `SHA256SUMS`, and `SHA256SUMS.minisig` from one release in a directory. Verify `install.sh` from that release using the steps above. The same command can extract a DEB or RPM for a user installation if those are the only packages in the signed release and the matching extractor is installed.

```sh
sh ./install.sh --from-directory ./raqsh-download
```

A source checkout of `install.sh` accepts your trusted Minisign key through `RAQSH_INSTALL_PUBLIC_KEY`. Each signed release installer already contains its release tag and key.

## Update or remove a user installation

Close Raqsh and verify and run the installer from the newer GitHub release. It replaces the app at the same path, so existing MCP registrations keep working. The installer uses the signed release version and library schema to check compatibility. Use `--allow-downgrade` for an intentional downgrade or to replace a legacy installation whose version is unknown. The library must use a schema supported by the selected release. Managed releases use the public update channel. Earlier separate commercial builds may provide updates through the original Ko-fi order.

To remove the installed app, delete `~/.local/opt/raqsh`, the `~/.local/bin/raqsh` link, and `applications/raqsh-user.desktop` under `${XDG_DATA_HOME:-$HOME/.local/share}`. These are separate from boards and preferences.
