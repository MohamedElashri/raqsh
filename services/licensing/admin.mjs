import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dashboard, signIn } from "./admin-view.mjs";
import { DAY, LicenceError, digest, opaque, uuid } from "./protocol.mjs";
import { withSnapshot } from "./snapshot.mjs";

const SESSION_SECONDS = 15 * 60;
const forbidden = () => new LicenceError(403, "forbidden", "Administrator authorization required.");
const invalid = () => new LicenceError(400, "invalid_request", "Check the administrator form values.");
const notFound = () => new LicenceError(404, "not_found", "Page not found.");

function integer(value, blank = false) {
  if (blank && value === "") return null;
  if (!/^\d{1,6}$/u.test(value ?? "")) throw invalid();
  return Number(value);
}

function endOfDate(value) {
  if (value === "" || value === null) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) throw invalid();
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) throw invalid();
  return parsed.getTime() / 1000 + DAY;
}

async function downloadBackup(ledger, response) {
  return withSnapshot(ledger.db, async (file) => {
    const { size } = await stat(file);
    response.writeHead(200, { "Content-Type": "application/vnd.sqlite3", "Content-Length": size,
      "Content-Disposition": 'attachment; filename="raqsh-licences.sqlite"' });
    await pipeline(createReadStream(file), response);
  });
}

export function createAdmin({ origin, auth, ledger, publicKeys, cookie, prefix, body }) {
  const flows = new Map();
  const sessions = new Map();
  const callbackWindow = 5 * 60;
  let starts = 0;
  let windowEnd = 0;
  let downloading = false;

  return async ({ request, response, url, cookies, send, redirect }) => {
    if (!auth || !origin.startsWith("https://")) throw notFound();
    const now = Math.floor(Date.now() / 1000);
    for (const entries of [flows, sessions]) {
      for (const [id, entry] of entries) {
        if (entry.expiry <= now) entries.delete(id);
      }
    }
    const token = cookies[`${prefix}raqsh-admin`] ?? "";
    const tokenKey = digest(token);
    const session = sessions.get(tokenKey);
    const path = url.pathname;
    if (request.method === "GET") {
      if (path === "/admin") return send(200, session
        ? dashboard(ledger.adminView(url.searchParams.get("q")), session, publicKeys, url.searchParams.get("saved") === "1")
        : signIn());
      if (path === "/admin/auth/start") {
        if (now >= windowEnd) { starts = 0; windowEnd = now + 60; }
        if (++starts > 30 || flows.size >= 200) throw new LicenceError(429, "retry_later", "Too many sign-in requests. Try again shortly.");
        const flow = await auth.begin();
        const id = opaque();
        flows.set(digest(id), { flow, expiry: now + callbackWindow });
        return redirect(String(flow.url), [cookie("raqsh-admin-flow", id, callbackWindow)]);
      }
      if (path === "/admin/auth/callback") {
        const id = digest(cookies[`${prefix}raqsh-admin-flow`] ?? "");
        const entry = flows.get(id);
        if (!entry) throw forbidden();
        flows.delete(id);
        let actor;
        try { actor = await auth.finish(url, entry.flow); }
        catch { throw forbidden(); }
        sessions.delete(tokenKey);
        if (sessions.size >= 200) throw new LicenceError(429, "retry_later", "Too many administrator sessions. Try again shortly.");
        const signedIn = opaque();
        sessions.set(digest(signedIn), { actor, csrf: opaque(), expiry: now + SESSION_SECONDS });
        return redirect("/admin", [cookie("raqsh-admin-flow", "", 0), cookie("raqsh-admin", signedIn, SESSION_SECONDS)]);
      }
      throw notFound();
    }

    if (request.method !== "POST" || request.headers.origin !== origin || !session) throw forbidden();
    const form = new URLSearchParams(await body(request, "application/x-www-form-urlencoded"));
    if (form.get("csrf") !== session.csrf || sessions.get(tokenKey) !== session || session.expiry <= Math.floor(Date.now() / 1000)) throw forbidden();
    if (path === "/admin/logout") {
      sessions.delete(tokenKey);
      return redirect("/admin", [cookie("raqsh-admin", "", 0)]);
    }

    const action = path.slice("/admin/".length);
    const owner = form.get("account");
    const reference = form.get("reference");
    const code = form.get("code");
    const device = form.get("device");
    const confirmed = () => { if (form.get("confirm") !== "yes") throw invalid(); };
    const actions = {
      purchase: [reference, () => ledger.recordPurchase(owner, reference)],
      refund: [reference, () => { confirmed(); ledger.refund(reference, owner); }],
      recover: [reference, () => { confirmed(); ledger.recoverPurchase(owner, reference); }],
      extend: [owner, () => ledger.extendTrial(owner, integer(form.get("days")))],
      courtesy: [owner, () => ledger.grantCourtesy(owner, integer(form.get("days"), true))],
      "revoke-courtesy": [owner, () => { confirmed(); ledger.revokeCourtesy(owner); }],
      "revoke-device": [device, () => { confirmed(); ledger.revoke(owner, device); }],
      "delete-account": [owner, () => { confirmed(); if (!uuid(owner)) throw invalid(); ledger.account(owner); ledger.deleteAccount(owner); }],
      "create-offer": [code, () => ledger.createOffer({ code, kind: form.get("kind"), amount: integer(form.get("amount"), true),
        checkout: form.get("checkout"), maxClaims: integer(form.get("claims"), true), expiry: endOfDate(form.get("expiry")) })],
      "disable-offer": [code, () => ledger.disableOffer(code)],
      backup: ["entitlement ledger", confirmed],
      hold: ["grant issuance", () => { confirmed(); ledger.holdAfterRestore(); }],
    };
    if (!Object.hasOwn(actions, action)) throw notFound();
    const [target, task] = actions[action];
    const fingerprint = digest(JSON.stringify([action, ...Array.from(form.entries()).filter(([key]) => !["request", "csrf"].includes(key))]));
    if (action === "backup" && downloading) throw new LicenceError(409, "backup_running", "Another backup download is in progress.");
    ledger.adminAction({ id: form.get("request"), actor: session.actor, action, target, reason: form.get("reason"), fingerprint }, task);
    if (action === "backup") {
      downloading = true;
      try { return await downloadBackup(ledger, response); }
      finally { downloading = false; }
    }
    const query = new URLSearchParams({ saved: "1" });
    if (form.get("q")) query.set("q", form.get("q").slice(0, 128));
    return redirect(`/admin?${query}`);
  };
}
