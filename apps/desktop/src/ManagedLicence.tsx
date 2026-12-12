import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { LicenseStatus } from "./AboutSettings";

type LicenceAction = "signIn" | "renew" | "signOut" | "installOffline";

type Approval = { code: string; expiresAt: number };

function date(seconds: number) {
  return new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function ManagedLicence({ status, statusError, onStatus }: {
  status?: LicenseStatus;
  statusError: string;
  onStatus: (status: LicenseStatus) => void;
}) {
  const [action, setAction] = useState<LicenceAction>();
  const [approval, setApproval] = useState<Approval>();
  const [error, setError] = useState("");
  const update = useRef(onStatus);
  update.current = onStatus;

  useEffect(() => {
    if (!approval) return;
    let cancelled = false;
    let timer = 0;
    async function poll() {
      try {
        const result = await invoke<LicenseStatus | null>("complete_managed_licence");
        if (cancelled) return;
        if (!result) timer = window.setTimeout(() => void poll(), 2500);
        else {
          setApproval(undefined);
          setError("");
          update.current(result);
        }
      } catch (failure) {
        if (!cancelled) {
          setApproval(undefined);
          setError(String(failure));
        }
      }
    }
    timer = window.setTimeout(() => void poll(), 1500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [approval]);

  async function change(next: LicenceAction, key?: string) {
    if (action || approval) return;
    setError("");
    setAction(next);
    try {
      if (next === "signIn") setApproval(await invoke<Approval>("begin_managed_licence"));
      else if (next === "installOffline") onStatus(await invoke<LicenseStatus>("install_managed_offline_licence", { key }));
      else onStatus(await invoke<LicenseStatus>(next === "signOut" ? "sign_out_managed_licence" : "renew_managed_licence"));
    } catch (failure) {
      setError(String(failure));
    } finally {
      setAction(undefined);
    }
  }

  function installOffline(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = String(new FormData(event.currentTarget).get("key")).trim();
    if (key) void change("installOffline", key);
  }

  const offline = status?.state === "offlineLicensed";
  const lease = status?.state === "managed" || status?.state === "managedExpired" ? status : undefined;
  const trialEnded = lease?.kind === "trial" && lease.trialEnd !== null && lease.trialEnd <= Date.now() / 1000;
  let message = statusError ? "Licence status unavailable." : "Checking licence status…";
  if (offline) message = "Offline licence active. You can edit without signing in.";
  if (status?.state === "signInRequired") message = "Sign in to start your trial or use your licence. You can still view and export your boards.";
  if (lease?.state === "managed") {
    message = `${lease.kind === "paid" ? "Licence active" : "Full trial"}. Offline editing is available until ${date(lease.expiresAt)}.`;
  }
  if (lease?.state === "managedExpired") {
    message = trialEnded
      ? "Your trial has ended. Buy a licence to keep editing. You can still view and export your boards."
      : "Offline editing access has expired. Go online to renew. You can still view and export your boards.";
  }
  return <section className="about-licence" aria-labelledby="about-licence-heading">
    <h3 id="about-licence-heading">Licence</h3>
    <p role="status">{message}</p>
    {lease?.kind === "trial" && lease.trialEnd && !trialEnded && <p>Trial ends {date(lease.trialEnd)}.</p>}
    <p>One licence covers you on all your computers, including at work. Each person needs their own licence. This is based on trust.</p>
    {statusError && <p role="alert" className="library-error">{statusError}</p>}
    {error && <p role="alert" className="library-error">{error}</p>}
    {approval && <p role="status">Confirm <strong><code>{approval.code}</code></strong> in your browser, then return here. The code expires at {date(approval.expiresAt)}.</p>}
    <div className="licence-actions">
      {approval ? <button type="button" onClick={() => setApproval(undefined)}>Cancel sign-in</button> : <>
        {(!offline && !lease?.canRenew) && <button type="button" className="primary" disabled={!!action} onClick={() => void change("signIn")}>
          {action === "signIn" ? "Opening sign-in…" : "Sign in"}
        </button>}
        {lease?.canRenew && <button type="button" disabled={!!action} onClick={() => void change("renew")}>
          {action === "renew" ? "Renewing…" : "Renew licence"}
        </button>}
        {(lease || offline) && <button type="button" disabled={!!action} onClick={() => void change("signOut")}>
          {action === "signOut" ? "Clearing licence…" : offline ? "Remove offline licence" : "Sign out of this app"}
        </button>}
      </>}
      <button type="button" onClick={() => {
        void invoke("open_licence_account").catch((failure) => setError(String(failure)));
      }}>Licence account and purchase</button>
    </div>
    {!offline && !approval && <details>
      <summary>Install offline licence</summary>
      <form className="licence-form" onSubmit={installOffline}>
        <label htmlFor="offline-licence">Offline licence from your account</label>
        <input id="offline-licence" name="key" autoComplete="off" spellCheck={false} required maxLength={4096} disabled={!!action} />
        <button type="submit" disabled={!!action}>Install offline licence</button>
      </form>
    </details>}
  </section>;
}
