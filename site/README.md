# Raqsh landing page

Build from the repository root with Nida 0.8.5 or newer and jq. Signed release builds also use curl and Minisign.

```sh
sh site/build.sh --base-url http://127.0.0.1:1702/
python3 -m http.server 1702 --directory site/public
```

The static output is in `site/public/`. For a signed release, the build copies the installer verified for the selected tag into that directory. Use `sh site/build.sh` for the production URL configured in `config.toml`.

The screenshots show `static/examples/raqsh-release-board.raqsh` open in the native macOS app during a live Codex pairing. The cropped images highlight queued feedback and the acknowledged task update. Each links to the full app screenshot. Open the example with **Import board** in Raqsh.

The hero serves 800px and 1600px WebP sizes alongside the full capture. If the capture changes, regenerate each size from `site/static/images/feedback-acknowledged-full.webp` with `cwebp -q 87 -m 6 -resize WIDTH 0 -metadata none INPUT -o OUTPUT`. Update the image dimensions in the homepage template and the Open Graph dimensions in `templates/partials/seo.html` if the full capture changes size.

## GitHub Pages

The **Publish website** workflow deploys changes to `site/` from `main` and supports manual runs from the same branch. It verifies the pinned Nida release and uploads `site/public/` to GitHub Pages. The production URL in `config.toml` sets the canonical links and sitemap for `https://melashri.net/raqsh/`.

## Trial pricing

Set `data/release.json` to `{"tag":null}` before launch. The site shows
release status and the source build link until the first release. Set
the exact `vMMYYYYNN` tag after publication. The build verifies the
immutable release, signed manifests, package digests, licence edition
and bundled terms. The download and installer links use that verified tag.

Set `license_product` in `data/downloads.toml` after verifying a real
payment through the service. Checkout is shown for a verified managed
release and opens the account page at the origin embedded in that release.
Clear the field to pause purchase links while keeping the managed download
available. Keep the `#licensing` and `#pricing` anchors for existing links.

Copy the approved managed section of the [EULA](content/eula.md) into
`branding/TRIAL-TERMS.txt` before tagging. Review the [privacy notice](content/privacy.md)
against the production deployment before opening checkout.
