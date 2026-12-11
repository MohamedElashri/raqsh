import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import type { LicenseStatus } from "./AboutSettings";

type Approval = { code: string; expiresAt: number };

function date(seconds: number) {
  return new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function ManagedLicence({ status, statusError, onStatus }: {
  status?: LicenseStatus;
  statusError: string;
  onStatus: (status: LicenseStatus) => void;
}) {
  const [action, setAction] = useState<"activate" | "renew">();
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

  async function change(next: "activate" | "renew") {
    if (action || approval) return;
    setError("");
    setAction(next);
    try {
      if (next === "activate") setApproval(await invoke<Approval>("begin_managed_licence"));
      else onStatus(await invoke<LicenseStatus>("renew_managed_licence"));
    } catch (failure) {
      setError(String(failure));
    } finally {
      setAction(undefined);
    }
  }

  const lease = status?.state === "managed" ? status : undefined;
  return <section className="about-licence" aria-labelledby="about-licence-heading">
    <h3 id="about-licence-heading">Licence</h3>
    <p role="status">{lease
      ? `${lease.kind === "paid" ? "Licence active" : "Full trial"}. Offline editing is available until ${date(lease.expiresAt)}.`
      : "Boards are read-only until you activate or renew Raqsh."}</p>
    {lease?.trialEnd && <p>Trial ends {date(lease.trialEnd)}.</p>}
    {statusError && <p role="alert" className="library-error">{statusError}</p>}
    {error && <p role="alert" className="library-error">{error}</p>}
    {approval && <p role="status">Confirm <strong><code>{approval.code}</code></strong> in your browser, then return here. The code expires at {date(approval.expiresAt)}.</p>}
    <div className="licence-actions">
      {approval ? <button type="button" onClick={() => setApproval(undefined)}>Cancel activation</button> : <>
        {!lease && <button type="button" className="primary" disabled={!!action} onClick={() => void change("activate")}>
          {action === "activate" ? "Opening sign-in…" : "Activate this device"}
        </button>}
        <button type="button" disabled={!!action} onClick={() => void change("renew")}>{action === "renew" ? "Renewing…" : "Renew licence"}</button>
      </>}
      <button type="button" onClick={() => {
        void invoke("open_licence_account").catch((failure) => setError(String(failure)));
      }}>Manage devices and purchase</button>
    </div>
  </section>;
}
