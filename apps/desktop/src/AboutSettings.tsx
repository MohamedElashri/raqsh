import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { ManagedLicence } from "./ManagedLicence";
import aboutLinks from "./about-links.json";
import { brand } from "./generated/brand";
import { edition } from "./generated/edition";
import icon from "./generated/icon.svg";
import license from "../src-tauri/generated/Raqsh-LICENSE.txt?raw";
import excalidrawLicense from "../src-tauri/licenses/Excalidraw-MIT.txt?raw";

const fontNotices = import.meta.glob<string>(
  ["../src-tauri/licenses/*OFL.txt", "../src-tauri/licenses/ComicShanns-MIT.txt", "./lean/fonts/OFL-*.txt"],
  { eager: true, query: "?raw", import: "default" },
);

type Stage = "disabled" | "idle" | "current" | "available" | "downloaded" | "installed";
type UpdateInfo = { currentVersion: string; version: string | null; stage: Stage };
export type LicenseStatus = { state: "trial"; daysRemaining: number; refreshAfterSeconds: number }
  | { state: "expired" } | { state: "licensed" } | { state: "offlineLicensed" } | { state: "signInRequired" }
  | { state: "managedExpired"; kind: "trial" | "paid"; trialEnd: number | null; canRenew: boolean }
  | { state: "managed"; kind: "trial" | "paid"; expiresAt: number; trialEnd: number | null; renew: boolean; canRenew: boolean; refreshAfterSeconds: number };
const actions = {
  idle: ["check_update", "Check for updates", "Checking GitHub…"],
  current: ["check_update", "Check again", "Checking GitHub…"],
  available: ["download_update", "Download update", "Downloading and verifying…"],
  downloaded: ["install_update", "Install update", "Installing update…"],
  installed: ["restart_updated", "Restart Raqsh", "Restarting Raqsh…"],
} as const;
type UpdateAction = (typeof actions)[keyof typeof actions][0] | "discard_update";
const projectLinks = [
  { label: "Project website", url: aboutLinks.website },
  { label: "Source code", url: aboutLinks.source },
  { label: "Release notes", url: aboutLinks.releases },
  { label: "Report an issue", url: aboutLinks.issues },
];

export function AboutSettings({ onClose, onBack, onRestart, licenseStatus, licenseError, onLicenceInstalled }: {
  onClose: () => void;
  onBack: () => void;
  onRestart: () => Promise<void>;
  licenseStatus?: LicenseStatus;
  licenseError: string;
  onLicenceInstalled: (status: LicenseStatus) => void;
}) {
  const [info, setInfo] = useState<UpdateInfo>();
  const [working, setWorking] = useState<UpdateAction>();
  const [error, setError] = useState("");
  const [linkError, setLinkError] = useState("");
  const [installingLicence, setInstallingLicence] = useState(false);
  const [installError, setInstallError] = useState("");
  const running = useRef(false);
  const licenceRunning = useRef(false);
  const licenceMessage = useRef<HTMLParagraphElement>(null);
  const busy = working !== undefined;
  const workingMessage = working === "discard_update" ? "Discarding download…"
    : Object.values(actions).find(([command]) => command === working)?.[2];

  useEffect(() => {
    // Reading the in-process state never contacts GitHub.
    let mounted = true;
    void invoke<UpdateInfo>("update_info").then((value) => { if (mounted) setInfo(value); })
      .catch((failure) => { if (mounted) setError(String(failure)); });
    return () => { mounted = false; };
  }, []);

  async function installLicence(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (licenceRunning.current) return;
    const key = String(new FormData(event.currentTarget).get("key")).trim();
    if (!key) {
      setInstallError("Paste your licence key first.");
      return;
    }
    licenceRunning.current = true;
    setInstallingLicence(true);
    setInstallError("");
    try {
      onLicenceInstalled(await invoke<LicenseStatus>("install_license", { key }));
      licenceMessage.current?.focus();
    } catch (failure) {
      setInstallError(String(failure));
    } finally {
      licenceRunning.current = false;
      setInstallingLicence(false);
    }
  }

  const action = edition.publicUpdates && info && info.stage !== "disabled" ? actions[info.stage] : undefined;
  const messages: Record<Stage, string> = {
    disabled: edition.publicUpdates
      ? "Get updates for this build from Release notes. In-app updates require a supported signed release package."
      : "Download commercial updates from your Ko-fi order.",
    idle: "Raqsh contacts GitHub when you check for or download an update.",
    current: "Raqsh is up to date.",
    available: `Version ${info?.version} is available.`,
    downloaded: `Version ${info?.version} is verified and ready to install.`,
    installed: `Version ${info?.version} is installed. Restart to use it.`,
  };

  async function perform(command: UpdateAction | undefined = action?.[0]) {
    if (!command || running.current) return;
    running.current = true;
    setWorking(command);
    setError("");
    try {
      if (command === "restart_updated") {
        await onRestart();
        return;
      }
      setInfo(await invoke<UpdateInfo>(command));
    } catch (failure) {
      setError(String(failure));
    } finally {
      running.current = false;
      setWorking(undefined);
    }
  }

  function openLink(event: MouseEvent<HTMLAnchorElement>) {
    event.preventDefault();
    const { href } = event.currentTarget;
    setLinkError("");
    void invoke("open_about_link", { url: href }).catch((failure) => setLinkError(String(failure)));
  }

  const blocked = busy || installingLicence;
  return <Modal title={`About ${brand.displayName}`} className="about-settings" cancel={() => {
    if (!running.current && !licenceRunning.current) onClose();
  }}>
    <header className="settings-header">
      <div className="settings-heading">
        <button type="button" aria-label="Back to Settings" disabled={blocked} onClick={onBack}><Icon name="back" size={16} /></button>
        <h2>About</h2>
      </div>
      <div className="about-header-actions">
        {!edition.trialDays && <a className="about-tip" href={aboutLinks.support} onClick={openLink}>
          <span aria-hidden="true">♥</span> Leave a tip on Ko-fi
        </a>}
        <button type="button" data-initial-focus disabled={blocked} onClick={onClose}>Done</button>
      </div>
    </header>
    <section aria-labelledby="about-heading">
      <div className="about-brand">
        <img src={icon} width="76" height="76" alt="" />
        <div>
          <h3 id="about-heading">{brand.displayName}</h3>
          {info && <p className="about-version">Version {info.currentVersion}</p>}
          {!edition.trialDays && <p className="edition-label">{edition.label}</p>}
          <p className="about-tagline">{brand.tagline}</p>
        </div>
      </div>
      <p className="about-description">Raqsh is a local-first whiteboard for planning with coding agents. Map task dependencies, sketch on the Excalidraw canvas, and share board feedback with agents you pair through MCP.</p>
      {!edition.trialDays && <p className="about-license-summary">
        {edition.summary} <a href={aboutLinks.eula} onClick={openLink}>End User Licence Agreement</a>
        {edition.publicUpdates && <> · <a href={aboutLinks.licensing} onClick={openLink}>Commercial licensing</a></>}
      </p>}
      <nav className="about-project-links" aria-label="Raqsh project links">
        {projectLinks.map(({ label, url }) => <a key={url} href={url} onClick={openLink}>{label}<Icon name="arrow" size={15} /></a>)}
      </nav>
    </section>
    {edition.managed ? <ManagedLicence status={licenseStatus} statusError={licenseError} onStatus={onLicenceInstalled} />
      : !!edition.trialDays && <section className="about-licence" aria-labelledby="about-licence-heading">
      <h3 id="about-licence-heading">Licence</h3>
      <p role="status" tabIndex={-1} ref={licenceMessage}>{licenseStatus?.state === "licensed"
        ? "A Raqsh licence is installed for this user."
        : licenseStatus?.state === "expired"
          ? "Your trial has ended. Existing boards are read-only. Install a licence to resume editing."
          : licenseStatus?.state === "trial"
            ? `${licenseStatus.daysRemaining} ${licenseStatus.daysRemaining === 1 ? "day" : "days"} left in your ${edition.trialDays}-day trial.`
            : licenseError ? "Licence status unavailable." : "Checking licence status…"}</p>
      {licenseError && <p className="library-error" role="alert">{licenseError}</p>}
      {licenseStatus?.state !== "licensed" && <>
        <a href={aboutLinks.licensing} onClick={openLink}>Get a licence</a>
        <form className="licence-form" onSubmit={(event) => void installLicence(event)}>
          <label htmlFor="licence-key">Licence key</label>
          <input id="licence-key" name="key" type="text" autoComplete="off" spellCheck={false}
            required maxLength={2048} disabled={blocked} />
          <button type="submit" className="primary" disabled={blocked}>{installingLicence ? "Verifying…" : "Install licence"}</button>
        </form>
        {installError && <p className="library-error" role="alert">{installError}</p>}
      </>}
    </section>}
    <section className="about-updates" aria-labelledby="about-updates-heading">
      <h3 id="about-updates-heading">Software updates</h3>
      <p role="status">{workingMessage ?? (info ? messages[info.stage] : "Loading version…")}</p>
      {error && <p className="library-error" role="alert">{error}</p>}
      {action && <button type="button" className="primary" disabled={busy} onClick={() => void perform()}>{action[1]}</button>}
      {info?.stage === "downloaded" && <button type="button" disabled={busy}
        onClick={() => void perform("discard_update")}>Discard download</button>}
      {info?.stage === "available" && <button type="button" disabled={busy}
        onClick={() => void perform("check_update")}>Check again</button>}
    </section>
    <footer className="about-credits">
      <p>Copyright © 2026 <a href={aboutLinks.author} onClick={openLink}>Mohamed Elashri</a> · <a href={aboutLinks.privacy} onClick={openLink}>Privacy</a></p>
      <details>
        <summary>{edition.licenseTitle}</summary>
        <pre tabIndex={0} aria-label="Raqsh license">{license}</pre>
      </details>
      <p>Drawing tools powered by <a href={aboutLinks.excalidraw} onClick={openLink}>Excalidraw</a>.</p>
      <details>
        <summary>Excalidraw MIT license</summary>
        <pre tabIndex={0} aria-label="Excalidraw license">{excalidrawLicense}</pre>
      </details>
      <details>
        <summary>Font licenses</summary>
        <pre tabIndex={0} aria-label="Font licenses">{Object.entries(fontNotices).map(([path, notice]) =>
          `${path.split("/").at(-1)}\n\n${notice.trim()}`).join("\n\n")}</pre>
      </details>
    </footer>
    {linkError && <p className="library-error" role="alert">{linkError}</p>}
  </Modal>;
}
