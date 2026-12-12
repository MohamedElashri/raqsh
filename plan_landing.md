# Raqsh Landing Page Redesign - Implementation Plan

Status: Implemented locally. See Section 14.15 of plan.md for verification and audit results.  
Scope: `site/` in `MohamedElashri/raqsh`  
Primary URL: `https://melashri.net/raqsh/`  
Delivery: A complete, production-ready redesign using the current Nida static-site pipeline

## 1. Mission

Redesign Raqsh's existing landing page into a polished, credible, fast developer-tool website. The page must make the product understandable within seconds, show the *real application* prominently, communicate the value of collaborating visually with coding agents, and make supported downloads straightforward.

**Positioning:** Raqsh is a local-first whiteboard for planning with coding agents, not a general-purpose whiteboard or another agent orchestration service.

**Canonical brand tagline:** `Draw the plan. Steer the agent.` (from `branding/brand.json`).

The redesign must be substantive: replace the current documentation-like information hierarchy with product-first storytelling, a strong hero, high-quality real screenshots, clear calls to action, and restrained visual identity. Do not equate "professional" with gradients, motion, component libraries, or additional JavaScript.

## 2. Non-negotiable constraints

1. **Keep Nida.** The website is built with Nida 0.8.5 in `.github/workflows/pages.yml`. Do not migrate to React, Next.js, Astro, Tailwind, or another site framework.
2. **Keep deployment unchanged.** The site is generated from `site/` into `site/public/` and deployed to GitHub Pages. Preserve the `https://melashri.net/raqsh/` subdirectory deployment, canonical URLs, and workflow. Do not introduce a hosting service or server runtime.
3. **Keep the product implementation untouched.** Do not modify the desktop app, MCP server, release tooling, installer, or application functionality to make the website easier to build. Redesign work belongs in `site/`, except this plan at the repository root.
4. **Respect the existing brand.** `branding/brand.json` currently sets `accent: "#895319"` and the tagline above. Treat `branding/` as the brand source of truth; use `#895319` as the primary brand accent. Complement it with restrained neutrals. Do not silently invent a new logo, color identity, or brand tagline.
5. **Show genuine product imagery.** Reuse the existing screenshots and, if new ones are needed, capture them from the actual app. Never fabricate screenshots, UI capabilities, testimonials, usage numbers, or compatibility badges.
6. **No new runtime dependencies by default.** Prefer semantic HTML, modern CSS, minimal vanilla JavaScript, and local assets. Add a dependency only with a concrete justification that outweighs its maintenance and bundle cost.
7. **Truthful licensing.** The repository is licensed under **PolyForm Noncommercial 1.0.0**, not an unrestricted open-source license. Use "source available" or describe free permitted personal/noncommercial use accurately; do not advertise unrestricted commercial use or call the software "MIT/open source."
8. **No unsupported claims.** "Local-first" and "boards stay on your device" are supported; do not claim end-to-end encryption, complete offline operation for agent integrations, zero telemetry, sandbox isolation, or broad platform support without verifying them in the source.
9. **No unrelated changes.** Preserve release asset names, GitHub URLs, and the existing site tooling unless an observed bug requires a targeted fix.
10. **Work in reviewable steps.** Inspect Git status first, preserve existing user changes, validate at each stage, and report any deviations from the plan explicitly.

## 3. Verified repository inventory

| Existing file | Role / expected treatment |
| --- | --- |
| `site/config.toml` | Nida configuration: base URL, SEO description, CSS minification, asset fingerprinting. Keep behavior; update copy only if needed. |
| `site/templates/base.html` | Shared HTML shell, masthead, footer, skip link. Redesign shared navigation without breaking non-home pages. |
| `site/templates/index.html` | Main homepage; primary redesign target. |
| `site/templates/partials/seo.html` | Canonical, OG/Twitter tags, `SoftwareApplication` JSON-LD. Keep and improve accuracy. |
| `site/content/_index.md` | Homepage title and description metadata. Synchronize with copy. |
| `site/static/css/site.css` | Existing compact stylesheet. Refactor into clear tokens/sections; stay in plain CSS. |
| `site/static/js/install.js` | Existing curl/wget toggle, copy behavior, and clipboard fallback. Preserve and harden. |
| `site/data/downloads.toml` | Release source and platform package names. Use as the single site source for package URLs. |
| `site/static/images/raqsh-mark.png` | Existing favicon/wordmark asset. Preserve unless updating from authoritative branding source. |
| `site/static/images/feedback-queued.webp` | Cropped real screenshot: feedback queued. |
| `site/static/images/feedback-acknowledged.webp` | Cropped real screenshot: feedback acknowledged. |
| `site/static/images/feedback-queued-full.webp` | Full real screenshot for display and lightbox link. |
| `site/static/images/feedback-acknowledged-full.webp` | Full real screenshot, currently used for social preview. |
| `site/static/examples/raqsh-release-board.raqsh` | Importable example board demonstrating the flow; retain and surface it. |
| `site/README.md` | Nida build/preview and GitHub Pages instructions. Update only to document new assets or authoring conventions. |
| `.github/workflows/pages.yml` | Pins Nida 0.8.5 and deploys generated `site/public/` output. Keep unchanged unless a real incompatibility is found. |
| `branding/brand.json`, `branding/icon.svg` | Authoritative brand identity; read-only for this task. |

Relevant release facts from the repository:

- macOS: universal (Apple silicon + Intel) ZIP `raqsh-macos-universal.zip`.
- Linux x86-64: Ubuntu/Debian `.deb` and Fedora `.rpm` packages.
- Current `install.sh` selects supported packages, fetches `SHA256SUMS`, and verifies the downloaded asset against it before installation. On macOS the app is ad hoc signed, not Apple-notarized; Gatekeeper may block initial launch.
- Bundled MCP helper pairs with Codex or Claude Code; users approve a pairing and start a fresh agent session. Board-scoped permissions are the default, with broader project access available upon pairing.
- The existing example shows queued feedback, agent acknowledgment, and a task status update.

Before implementing, recheck these details against the current branch and published release; do not assume releases or paths are unchanged.

## 4. Success criteria and primary user journey

A first-time visitor should be able to answer the following without scrolling much:

1. **What is it?** A visual, local-first planning board for coding agents.
2. **Why do I need it?** I can understand a plan, review task dependencies, and steer agent work without deciphering long text-only exchanges.
3. **Does it work with my setup?** Codex / Claude Code; macOS or supported Linux packages.
4. **What does the application look like?** A large, authentic, legible screenshot.
5. **How do I try it?** A prominently displayed download CTA and understandable package choices.

Primary conversion: opening an appropriate installer/download link. Secondary conversion: viewing the GitHub repository or importing the example board.

**Qualitative bar:** The page should feel like a mature native developer tool, not a README rendered as HTML. It should be editorial, calm, easy to scan, and feature actual product UI rather than decorative illustrations.

## 5. Design direction and tokens

### 5.1 Visual principles

- **Premium and restrained:** warm-white page, deep neutral text, warm gold-brown Raqsh accent, quiet borders, selective shadows.
- **Product first:** one hero screenshot is more valuable than multiple symbolic illustrations. Every secondary graphic should clarify a feature or workflow.
- **Clear hierarchy:** large editorial headline, concise supporting sentence, obvious CTA, progressively smaller section headings and body text.
- **Distinct sections:** use whitespace, section rhythm, alternating image/text layouts, and subtle surface changes rather than identical cards everywhere.
- **Native-app feeling:** screenshots framed as the desktop application, with authentic chrome where present; no fake browser window around desktop screenshots.
- **Readable by default:** text contrast, line length, touch targets, keyboard navigation, and reduced-motion support are requirements, not polish tasks.

### 5.2 Initial design-token proposal

Use CSS custom properties; adjust exact values after screenshot-based visual review. Preserve `--brand: #895319` or alias it to the canonical token.

```css
:root {
  color-scheme: light;
  --color-bg: #faf9f6;
  --color-surface: #ffffff;
  --color-surface-muted: #f2f0eb;
  --color-ink: #25231f;
  --color-muted: #615d55;
  --color-line: #dedbd4;
  --color-brand: #895319;
  --color-brand-hover: #704012;

  --radius-sm: 0.5rem;
  --radius-md: 0.875rem;
  --radius-lg: 1.375rem;
  --content-max: 72rem;
  --prose-max: 65ch;
  --gutter: clamp(1rem, 4vw, 3rem);
}
```

These are starting values, **not** a mandate to overwrite the existing brand. Check contrast ratios for all actual foreground/background combinations, especially brand-colored body text and buttons.

### 5.3 Layout, type, and rhythm

- Wide layout container: `min(calc(100% - 2 * var(--gutter)), var(--content-max))`, roughly 1152px maximum.
- Text subcontainer: 60-70 characters per line; avoid stretching paragraphs across the full screenshot width.
- Hero `h1`: `clamp(2.8rem, 6vw, 4.75rem)`; mobile remains prominent and naturally wraps.
- Section `h2`: `clamp(2rem, 4vw, 3rem)`; `h3` below that, not every heading at ~17px.
- Supporting hero copy: approximately 1.125-1.25rem desktop, 1-1.125rem mobile.
- Body: 1rem minimum except captions and precise interface labels.
- Use a high-quality system font stack first. A self-hosted, subsetted font may be added only if it yields a visible improvement without a disproportionate payload/CLS cost. No externally hosted fonts or runtime font CDNs.
- Section spacing: approximately 5-7rem desktop, 3-4.5rem mobile; avoid arbitrary one-off margins in each component.
- Responsive widths to design/test: 320, 360, 390, 768, 1024, and 1440px.

## 6. Final homepage information architecture

The implementation should follow this order. Minor rearrangements are allowed when screenshots or responsive behavior make them demonstrably better, but do not revert to a text-first documentation page.

### Section A: Global header

**Content:** Raqsh mark + wordmark; anchors to `Why Raqsh`, `How it works`, `Integrations`; GitHub link; prominent `Download` CTA.

**Behavior:**

- Clean desktop header and simplified mobile header. On narrow screens do not squeeze 5 links into one line; reduce link count or use a minimal accessible menu only if required.
- If a mobile menu is introduced, its state, focus handling, Escape behavior, and `aria-expanded` must be correct. Prefer avoiding a menu entirely if a compact layout works.
- Keep the `Skip to content` link and visible focus states.
- All internal links work at `/raqsh/`, not only at `/`.

### Section B: Hero and primary product visual

**Eyebrow:** `A local-first whiteboard for coding agents`.

**Headline, preferred:** `Draw the plan. Steer the agent.`

**Supporting copy, starting point:**
> Turn agent plans into a visual task board. Review dependencies, sketch changes, send feedback, and follow progress with Codex or Claude Code.

Clarify in adjacent copy or the workflow section that an agent can create board cards through the MCP integration; do not imply arbitrary written plans are automatically imported without user action.

**CTAs:**

- Primary: `Download Raqsh` -> `#download` (platform choices). Do not silently guess and auto-download based on `navigator.platform`.
- Secondary: `View on GitHub` -> source URL from `downloads.toml`.
- Small support line: `macOS (Apple silicon + Intel) / Ubuntu / Debian / Fedora` (verify against current release).

**Visual:**

- Place one **large genuine screenshot** immediately below the hero text, in an approximately 1000-1150px visual frame.
- Use an existing full-size app screenshot as the initial hero asset; if unsuitable, capture a new representative full-board screenshot from the app.
- Ensure task cards, hand-drawn annotations, edges, and agent panel are visible at desktop sizes. Avoid over-cropping just to fill a wide decorative aspect ratio.
- Give the screenshot a meaningful `alt`; link to a full-size version only if that adds genuine utility.
- Use correct intrinsic dimensions and an efficient WebP/AVIF representation. Hero image is not lazy-loaded when above the fold.

### Section C: Value proposition / why a board

**Headline:** `From long agent plans to shared understanding.`

One short paragraph about the problem: textual plans become difficult to audit, reprioritize, and follow. Raqsh gives the user a spatial view of tasks and dependencies and a place for feedback.

Follow with **three lightweight feature statements**, ideally without repetitive boxed cards:

1. `See the work` - task cards, connections, statuses.
2. `Shape the plan` - sketch, annotate, reprioritize, and change sequencing.
3. `Stay in the loop` - queued feedback, acknowledgments, and board updates.

Avoid promising synchronization or autonomous task execution beyond documented functionality.

### Section D: How it works / real workflow story

**Headline:** `Plan. Review. Keep moving.`

Use a real example from `raqsh-release-board.raqsh`:

1. **Build the board.** A user creates/imports a project board and asks a paired agent to create or edit task cards and dependencies.
2. **Review the plan.** The user marks up, moves, or annotates tasks and queues targeted feedback.
3. **See the response.** The agent reads feedback through MCP, acknowledges it, responds, and updates task state.

Use the existing queued/acknowledged screenshots for a **large, legible comparison**. Prefer a simple accessible two-state toggle (`Feedback queued` / `Acknowledged`) or two stacked full-width frames over a heavy carousel. Do not build an auto-playing interaction.

The existing screenshots must remain clickable to view the full original and retain descriptive alt text. Provide a visible link to download the sample `.raqsh` board.

### Section E: Integrations and local-first details

**Headline:** `Works with the coding agents you already use.`

Explain concretely and briefly:

- **Codex and Claude Code** are the currently documented supported clients.
- Raqsh bundles a **local MCP server** within its desktop packages.
- Pair through the **Agents** panel, approve the setup, then start a new agent session.
- Paired clients can read/create/edit board cards, dependencies, task statuses, and feedback according to granted scope.
- Pairings are board-scoped by default; project-wide access must be explicitly approved. Pairing can be revoked in the app.
- Boards are stored on the user's device. Avoid implying agent requests necessarily remain entirely offline.

Use real UI detail from an agent-panel screenshot if it reinforces comprehension. Avoid an indiscriminate wall of logos; plain type with optional official marks is sufficient.

### Section F: Download / install

**Anchor:** `id="download"`; update existing `/#install` anchors carefully (prefer preserving an `#install` alias or redirects where appropriate so shared links do not silently break).

**Headline:** `Get Raqsh for your desktop.`

Downloads should be more prominent than terminal installation:

- **macOS** - `Apple silicon and Intel`, universal `.zip`.
- **Ubuntu / Debian** - `Linux x86-64`, `.deb`.
- **Fedora** - `Linux x86-64`, `.rpm`.

Use exact package names/URLs from `site/data/downloads.toml`; do not duplicate filenames in HTML. Where data fields do not fully express display copy, extend TOML minimally and update all consumers. Confirm assets exist in the latest **published** release before presenting them as available.

Then show `Install via terminal` as an optional, secondary method, using the current `curl`/`wget` switch and a useful copy button. Do not imply that `curl | sh` is the only route. Consider a brief note: the installer verifies the downloaded package against the release checksum; this is **not** a substitute for independent publisher-signature trust.

Keep a collapsible **macOS first launch** note explaining the lack of Apple notarization and the existing verification-first process. Do not casually advertise disabling Gatekeeper broadly; preserve the specific-app procedure from current documentation.

Include the release page, license link, and link to the example board somewhere near the download/FAQ area.

### Section G: FAQ (short)

Use 4-5 disclosure items (`<details>` is preferred over writing a custom accordion). Answer:

- Which operating systems and CPU architectures are currently supported?
- Which agent clients work with Raqsh?
- Are my boards stored locally?
- Why does macOS show a first-launch warning?
- Can I use Raqsh commercially? (State PolyForm Noncommercial terms clearly and link to `LICENSE`; do not invent commercial-license purchase instructions.)

Never add a pricing section, testimonials, waitlist, newsletter form, or anonymous metrics unless real product/business requirements exist.

### Section H: Footer

Minimal, purposeful links: GitHub/source, releases, issues, license. Optional small tagline. No dead links, social networks without maintained profiles, or false copyright/organization claims.

## 7. Screenshot and asset strategy

1. **Audit existing assets** for dimensions, crops, display quality, accuracy, and file size. Compare with the live UI before deciding what can be reused.
2. **Hero:** use a real full app screenshot with sufficient canvas context. If the existing `feedback-acknowledged-full.webp` (2688 x 1300 in existing SEO metadata; verify actual file) is visually cluttered, create one cleaner capture from the current desktop app and optimize it.
3. **Workflow:** keep the current 1408 x 500 cropped queued and acknowledged screenshots if they accurately show the states. Their full-size versions should stay available via links.
4. **Integrations:** optionally show an authentic Agents panel capture from the app or the existing `docs/images/agents.png` if it is up to date. Re-encode into `site/static/images/` and avoid cross-repo runtime asset dependencies.
5. **Brand:** use the actual mark. Do not replace it with a generic doodle icon or redesign the product brand in this site-only task.
6. **Optimization:** export WebP/AVIF at sensible dimensions and quality; remove unnecessary metadata; do not upscale sources. Specify width/height attributes to prevent layout shift.
7. **Accessibility:** all meaningful screenshots need genuinely descriptive alt text. Decorative imagery gets empty alt text. Do not embed crucial explanatory copy inside an image alone.
8. **No fake visuals:** do not generate synthetic agent-status screenshots or pretend a static illustration is a real product feature.

## 8. HTML, CSS, and JavaScript implementation

### HTML and templates

- Preserve Nida's existing template conventions (`define`, `template`, `asset`, `relURL`, `.Data.downloads`). First inspect the existing templates and generated HTML; do not assume unsupported template helpers.
- Keep one semantic `<main id="main">`, one `<h1>`, ordered headings, logical landmarks, `<figure>`/`<figcaption>` for examples, `<nav aria-label>` for navigation, and visible link semantics.
- Consider extracting template partials only for genuinely repeated, complex sections. A single readable index template may be easier to maintain than excessive fragmentation.
- Avoid invalid interactive nesting (e.g., buttons inside linked screenshots).
- Retain working 404 page, skip link, footer, and SEO partials across all pages.

### CSS

- Build a small coherent token layer and section-specific classes; avoid thousands of utility classes or deeply nested selectors.
- Use CSS Grid/Flexbox with `minmax(0, 1fr)`, fluid gutters, `clamp()`, and sensible breakpoint-driven stacking.
- Avoid clipping real screenshots on mobile; use scaled images, a deliberate horizontal scroll region only where justified, or a separate authentic mobile crop of the desktop capture.
- Use lightweight borders, subtle shadow only where needed, restrained hover transitions, and clear `:focus-visible` outlines.
- Respect `prefers-reduced-motion: reduce`. Do not introduce parallax, continuous marquee, scroll hijacking, or autoplay animations.
- Ensure pointer targets are approximately 44 x 44 CSS px or comfortably padded in practice.
- Avoid forced `overflow-x: hidden` as a workaround for broken layouts.

### JavaScript

- Retain the existing tiny `site/static/js/install.js` behavior: curl/wget toggling, command copying, clipboard fallback, and announcement to screen readers.
- If the workflow comparison uses tabs, implement only the small state transition needed: proper button roles/state, keyboard interaction if adopting ARIA tabs, and truthful accessible labels. A two-button segmented toggle with ordinary buttons may be simpler than full ARIA tabs.
- Keep meaningful default content visible when JS is disabled (progressive enhancement). A JS failure must not hide the install command or major sections.
- Scope scripts to the homepage or guard missing elements gracefully.
- Do not add analytics, trackers, consent overlays, animation libraries, React hydration, or unnecessary third-party scripts.

## 9. SEO, trust, and release correctness

- Retain accurate page title, meta description, canonical URL, OG/Twitter metadata, sitemap, and `SoftwareApplication` JSON-LD.
- Align homepage description (`site/content/_index.md`) and global description (`site/config.toml`); avoid contradictory naming and stale descriptions.
- If a new social preview image is created, update image URL, alt, media type, and **actual** width/height together. Use a real screenshot/brand artwork, not a misleading mock product UI.
- Maintain the current `base_url`, asset fingerprinting, and CSS minification settings; ensure no `/images/...` absolute-root paths break when hosted under `/raqsh/`.
- Confirm newest release URLs for `.zip`, `.deb`, `.rpm`, `install.sh`, and `SHA256SUMS` before finalizing download elements. Keep links sourced from TOML.
- Use `rel="noopener noreferrer"` where needed for `target="_blank"` links, although opening downloads and source in the same tab is acceptable.
- Do not claim the site is "open source" or "free for all uses." Include the noncommercial license distinction and a working link to `LICENSE`.
- Do not present SHA256 checksums as publisher signatures. Preserve the existing specific security caveats for macOS.

## 10. Step-by-step implementation sequence

### Phase 0 - Baseline inspection (no functional edits)

- [x] Check `git status` and preserve any pre-existing changes.
- [x] Read `site/README.md`, Nida config, all current site templates, CSS, JS, TOML data, SEO partial, and pages workflow.
- [x] Check `branding/brand.json` and `branding/icon.svg` to confirm branding constraints.
- [x] Inspect current real screenshots (including full originals), example board, README product claims, LICENSE, and installer.
- [x] Run and record baseline `nida check site` and `nida build site`, with Nida 0.8.5 or an explicitly compatible version.
- [x] Inspect the current output at desktop and phone widths; list specific layout problems observed (not generic design complaints).
- [x] Confirm latest release asset availability and package/platform accuracy.

**Gate:** no implementation begins until current working behavior and supported claims have been established.

### Phase 1 - Page content and visual structure

- [x] Write concise page copy using the section hierarchy in Section 6.
- [x] Replace the small text-first hero with proper typographic hierarchy and first-screen CTA.
- [x] Reorganize sections into hero, value proposition, real workflow, integrations, download, FAQ, footer.
- [x] Make the real application screenshot the dominant asset.
- [x] Keep meaningfully complete no-JS HTML output.

**Gate:** the page remains understandable from textual HTML alone and all user-visible claims are traceable to the repository.

### Phase 2 - CSS design system and responsive implementation

- [x] Implement tokens, typography, gutters, section layouts, screenshot framing, button hierarchy, and surfaces.
- [x] Make the layout coherent at 320-1440px widths, including horizontal images and install commands.
- [x] Check navigation wrap, heading reflow, screenshot legibility, and download card stacking.
- [x] Implement visible focus and reduced-motion behavior.
- [x] Eliminate unnecessary decorative cards or repeated visual motifs.

**Gate:** desktop and mobile both look purpose-designed, not just a compressed desktop layout.

### Phase 3 - Authentic product media and workflow demonstration

- [x] Reuse/optimize screenshots; capture additional actual app screenshots only if needed.
- [x] Add screenshot sizes, correct aspect handling, lazy loading for below-fold images, and useful captions.
- [x] Present queued-versus-acknowledged feedback clearly, with a no-JS fallback.
- [x] Preserve the example-board download and full-image links.

**Gate:** no fake product visuals; screenshots can be interpreted at their rendered sizes.

### Phase 4 - Download interactions and documentation

- [x] Build platform-first download area from `downloads.toml`.
- [x] Preserve and re-test existing install-command copy and curl/wget toggle behavior.
- [x] Keep first-launch instructions clear and collapsed by default.
- [x] Preserve existing `#install` deep links; implement `#download` if desired without breakage.
- [x] Add accurate FAQ and licensing language, avoiding speculative capabilities.

**Gate:** every visible CTA leads to the correct destination and all installation guidance matches current release artifacts.

### Phase 5 - SEO, accessibility, performance, release validation

- [x] Update page metadata and structured data only as required by the new copy/images.
- [x] Run Nida check/build and manually inspect generated HTML for broken URLs, invalid assets, and subpath mistakes.
- [x] Test no-JS fallback, keyboard-only navigation, screen-reader semantics, contrast, reduced motion, and mobile overflow.
- [x] Measure bundle and page weight; optimize before adding dependencies or motion.
- [x] Compare desktop/mobile screenshot outputs with the baseline and review for clarity, spacing, visual consistency, and regressions.
- [x] Update `site/README.md` only if the redesign introduces new asset-authoring or QA procedures.

**Gate:** all Section 11 release criteria pass before considering the task complete.

## 11. Validation and acceptance checklist

### Build and routing

```sh
nida check site
nida build site
nida serve site --base-url http://127.0.0.1:1702/
```

Additionally test a build with the published subpath as explicitly supported by the site's README:

```sh
nida build site --base-url https://melashri.net/raqsh/
```

- [x] Nida 0.8.5 production build succeeds without modifications to GitHub Pages workflow.
- [x] No broken references to JS, CSS, screenshots, favicon, downloads, or `#install`.
- [x] Relative/absolute URLs in generated output resolve under `/raqsh/` (not only at domain root).
- [x] Existing 404 page and other shared-template outputs remain valid.
- [x] Release links point to actual current published packages, not hypothetical assets or drafts.

### Accessibility

- [x] Valid heading order; one `<h1>`; main landmark and working skip link.
- [x] Logical keyboard tab order and clearly visible focus on all interactive elements.
- [x] Buttons and links have descriptive accessible names; no inaccessible hover-only content.
- [x] Screenshots have meaningful alt text, and image-only state differences have corresponding text.
- [x] Color contrast meets WCAG AA for normal/large text and relevant controls.
- [x] Mobile controls remain comfortably tappable and text stays legible at 200% zoom.
- [x] `prefers-reduced-motion` is respected; no auto-advancing media.
- [x] Essential content and download links remain available when JavaScript is off.

### Responsive visual review

- [x] Inspect 320, 360, 390, 768, 1024, and 1440px widths.
- [x] Hero headline reflows naturally; buttons do not overlap or disappear.
- [x] Screenshots maintain readable, intentional scaling, without arbitrary destructive crops.
- [x] Body copy has controlled line lengths on large screens.
- [x] No horizontal page overflow or unscrollable/cut-off install commands.
- [x] Feature density and section rhythm remain coherent on phones and desktop.
- [x] Page looks professional without requiring animation or external fonts.

### Performance targets (practical budgets, not invented measured scores)

- [x] No new JavaScript framework, third-party trackers, or remote font requests.
- [x] Aim for total first-load transfer **under 300 KB** for HTML, CSS, JS, and above-the-fold imagery on a typical desktop viewport, excluding any full-resolution images only opened on click. If not achievable without harming screenshot clarity, document why and optimize the trade-off.
- [x] Aim for page-specific JS **under 15 KB uncompressed** and authored CSS **under 35 KB uncompressed**; avoid artificial code compression that harms maintainability.
- [x] Images have dimensions; below-the-fold captures are lazy-loaded; hero fetch is not needlessly delayed.
- [x] Test Lighthouse (mobile and desktop) if available; target >=95 for Accessibility, Best Practices, and SEO, with performance >=90 under the tested conditions. The final mobile performance runs fell below the target. See plan.md Section 14.15 for conditions and scores.
- [x] No visual layout shift caused by image loading or font swaps.

### Content and trust

- [x] Product copy accurately explains plan cards, feedback, statuses, Codex/Claude Code, and the bundled MCP helper.
- [x] No claim that all agent data remains on-device; distinguish local board storage from paired agent interactions.
- [x] The non-notarized macOS situation and verification-first first-launch instructions remain accurate.
- [x] PolyForm Noncommercial license and source links are represented correctly.
- [x] No testimonials, user counts, performance metrics, or unsupported platform claims are invented.

## 12. Agent execution rules

- Begin by inspecting the current repository. **Do not blindly apply the filenames or copy above if the current branch differs.** Treat this plan as direction plus verified baseline, not as a substitute for code inspection.
- Implement the redesign fully; do not stop after writing a mockup, a CSS palette, or a TODO list.
- Prefer small, cohesive file changes; do not reformat unrelated code or modify app internals.
- Do not add packages solely for visual effects, icon libraries, rendering, animation, or screenshot galleries.
- If a proposed design conflicts with actual Raqsh functionality, prefer the product's real behavior and fix the copy.
- If authentic new screenshots cannot be captured in the execution environment, reuse the current verified screenshots and document the limitation. **Never substitute fake UI art.**
- Do not deploy, push to `main`, or publish a release without an explicit instruction to do so.
- Reuse the repo's established conventions and validation tools. If a command is unavailable, explain the blocker and perform the closest feasible checks without inventing success.
- At the end, self-review against the acceptance checklist, fix obvious issues, and give a concise change summary.

## 13. Deliverables

1. Updated `site/templates/index.html` with the new content architecture and semantic structure.
2. Updated `site/templates/base.html` for a polished but lightweight header/footer (only if required).
3. Updated `site/static/css/site.css` with coherent design tokens, responsive layout, focus states, and minimal effects.
4. Updated `site/static/js/install.js` and optionally one small new vanilla-JS module only if useful interaction genuinely requires it.
5. Optimized **real** application screenshots in `site/static/images/`, reusing existing assets whenever possible.
6. Updated homepage metadata, SEO/social preview, and download data only as needed.
7. Updated `site/README.md` if developer instructions materially changed.
8. Final implementation report containing:
   - summary of changes and changed files;
   - desktop/mobile visual inspection findings (screenshots if available);
   - exact validation commands and actual results;
   - first-load asset weight and any measurable performance checks;
   - any trade-offs, unverified claims, or remaining blockers.

## 14. Explicit non-goals

- Rebuilding Raqsh's desktop UI, MCP protocol, agent pairing, or release process.
- Redesigning the core Raqsh brand, generating a replacement logo, or changing `branding/`.
- Adding a blog, login system, CMS, payment page, cloud service, marketing analytics, or newsletter.
- Migrating away from Nida or GitHub Pages.
- Adding a heavy interactive demo or in-browser whiteboard emulator.
- Inventing a marketing narrative unsupported by the shipped application.

## 15. Definition of done

The work is complete only when **the existing Nida/GitHub Pages system still builds**, the homepage has a materially improved visual hierarchy and credible real product imagery, downloads are easy to discover and correct, all product/licensing/security claims remain accurate, and the mobile experience is as intentional as the desktop experience. The agent must test and report its work rather than declaring the redesign finished based solely on a plausible HTML/CSS diff.
