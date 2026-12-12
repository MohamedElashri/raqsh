import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { createAdmin } from "./admin.mjs";
import { identity } from "./identity.mjs";
import { koFiPayments, priceInCents } from "./kofi.mjs";
import * as portal from "./portal.mjs";
import { LicenceError, decode, digest, opaque, signer } from "./protocol.mjs";
import { Entitlements, koFiLink } from "./store.mjs";

const notFound = () => new LicenceError(404, "not_found", "Page not found.");
const invalid = () => new LicenceError(400, "invalid_request", "Invalid licence request.");
const forbidden = () => new LicenceError(403, "forbidden", "This request was not authorized.");

async function body(request, type, maximum = 4096) {
  if (request.headers["content-type"]?.split(";")[0] !== type) throw invalid();
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maximum) throw invalid();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

async function json(request, keys) {
  let value;
  try { value = JSON.parse(await body(request, "application/json")); }
  catch { throw invalid(); }
  if (!value || Array.isArray(value) || typeof value !== "object" ||
      Object.keys(value).length !== keys.length || keys.some((key) => typeof value[key] !== "string")) throw invalid();
  return value;
}

export function service({ origin, ledger, issuer, auth, product, adminAuth, trustedProxy, payments, renewalKey }) {
  if (renewalKey?.length !== 32) throw new Error("Configure the account renewal key.");
  if (trustedProxy && !isIP(trustedProxy)) throw new Error("Configure the direct reverse proxy's IP address.");
  const secure = new URL(origin).protocol === "https:";
  const prefix = secure ? "__Host-" : "";
  const cookie = (name, value, age) => `${prefix}${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
  const signin = new Map();
  const authRate = new Map();
  const apiRate = new Map();
  const approvalRate = new Map();
  const offerRate = new Map();
  const paymentRate = new Map();
  const statusRate = new Map();
  const admin = createAdmin({ origin, auth: adminAuth, ledger, publicKeys: [issuer.publicKey], cookie, prefix, body });

  function rate(entries, key, limit, window) {
    const now = Date.now();
    for (const [id, state] of entries) if (state.expires <= now) entries.delete(id);
    const state = entries.get(key) ?? { count: 0, expires: now + window };
    if (state.count >= limit || (!entries.has(key) && entries.size >= 4096)) throw new LicenceError(429, "retry_later", "Try again shortly.");
    state.count++;
    entries.set(key, state);
  }

  function requestAddress(request) {
    const peer = request.socket.remoteAddress?.replace(/^::ffff:(?=\d)/u, "");
    if (!trustedProxy || peer !== trustedProxy) return peer;
    const forwarded = request.headers["x-raqsh-client-ip"];
    if (typeof forwarded !== "string" || !isIP(forwarded)) throw invalid();
    return forwarded;
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const csp = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
    response.setHeader("Content-Security-Policy", csp);
    if (secure) response.setHeader("Strict-Transport-Security", "max-age=31536000");
    const send = (status, data) => {
      const html = typeof data === "string";
      response.writeHead(status, { "Content-Type": html ? "text/html; charset=utf-8" : "application/json" });
      response.end(html ? data : JSON.stringify(data));
    };
    const redirect = (location, cookies) => {
      if (cookies) response.setHeader("Set-Cookie", cookies);
      response.writeHead(303, { Location: location }).end();
    };
    let api = false;
    try {
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw invalid();
      const path = url.pathname;
      api = path.startsWith("/v1/");
      const method = request.method;
      if (path === "/health" && method === "GET") {
        try {
          if (ledger.db.prepare("SELECT 1 FROM control WHERE id=1").get()) return send(200, { status: "ok" });
        } catch {}
        return send(503, { status: "unavailable" });
      }
      if (path === "/webhooks/kofi") {
        if (!payments || !secure || method !== "POST") throw notFound();
        api = true;
        rate(paymentRate, requestAddress(request), 600, 60_000);
        payments.handle(new URLSearchParams(await body(request, "application/x-www-form-urlencoded", 64 * 1024)), ledger);
        return send(200, { accepted: true });
      }
      if (api && method === "POST") {
        const address = requestAddress(request);
        rate(apiRate, address, 600, 60_000);
        switch (path) {
          case "/v1/sign-ins": {
            rate(authRate, address, 60, 60_000);
            const { secretHash } = await json(request, ["secretHash"]);
            const flow = ledger.createSignIn(secretHash);
            return send(201, { ...flow, url: `${origin}/desktop/sign-in?id=${flow.id}` });
          }
          case "/v1/sign-ins/complete": {
            const { id, secret } = await json(request, ["id", "secret"]);
            const result = ledger.finishSignIn(id, secret, renewalKey);
            return result ? send(200, { grant: issuer.issue(result.grant), renewal: result.renewal }) : send(202, { pending: true });
          }
          case "/v1/renew": {
            const { renewal } = await json(request, ["renewal"]);
            return send(200, { grant: issuer.issue(ledger.renew(renewal, renewalKey)) });
          }
          default: throw notFound();
        }
      }
      if (api) throw notFound();

      const cookies = Object.fromEntries((request.headers.cookie ?? "").split(/; */u).map((item) => item.split("=", 2)));
      if (path === "/admin" || path.startsWith("/admin/")) return await admin({ request, response, url, cookies, send, redirect });
      const token = cookies[`${prefix}raqsh-license`] ?? "";
      const session = ledger.session(token);
      if (method === "GET") {
        if (payments && path === "/account/checkout.js") {
          return response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(portal.checkoutScript);
        }
        if (path === "/account/checkout" || path === "/account/checkout/status") {
          if (!payments) throw notFound();
          if (!session) return path.endsWith("/status") ? send(401, { status: "signed_out" }) : redirect("/account");
          const paid = ledger.account(session.owner).paid;
          const pending = !paid && session.emailKey && ledger.checkoutIntent(session.owner, session.emailKey);
          if (path.endsWith("/status")) {
            api = true;
            rate(statusRate, session.owner, 40, 60_000);
            return send(200, { status: paid ? "paid" : pending ? "pending" : "closed" });
          }
          if (!pending) return redirect("/account");
          response.setHeader("Content-Security-Policy", `${csp}; script-src 'self'; connect-src 'self'`);
          return send(200, portal.checkout(pending));
        }
        if (path === "/" || path === "/account") return send(200, session
          ? portal.account({ ...ledger.account(session.owner), notice: url.searchParams.get("claimed") === "1" }, session, product, payments, ledger.isRetired())
          : portal.page("Raqsh licence", '<p><a href="/auth/start">Sign in to manage your licence</a></p>'));
        if (path === "/privacy") return send(200, portal.privacy());
        if (path === "/desktop/sign-in") {
          const entry = ledger.signIn(url.searchParams.get("id"));
          return send(200, portal.desktopSignIn(entry.id, digest(entry.id).slice(0, 8), session));
        }
        if (path === "/account/delete" && session) return send(200, portal.deleteAccount(session, ledger.account(session.owner).paid));
        if (path === "/auth/start") {
          rate(authRate, requestAddress(request), 60, 60_000);
          const desktopSignIn = url.searchParams.get("desktopSignIn");
          if (desktopSignIn) ledger.signIn(desktopSignIn);
          for (const [key, flow] of signin) if (flow.expires <= Date.now()) signin.delete(key);
          if (signin.size >= 2000) throw new LicenceError(429, "retry_later", "Try again shortly.");
          const flow = await auth.begin();
          const id = opaque();
          signin.set(id, { flow, desktopSignIn, expires: Date.now() + 10 * 60_000 });
          return redirect(String(flow.url), [cookie("raqsh-auth", id, 600)]);
        }
        if (path === "/auth/callback") {
          const id = cookies[`${prefix}raqsh-auth`];
          const record = signin.get(id);
          if (!record || record.expires <= Date.now()) throw forbidden();
          signin.delete(id);
          let subject;
          try { subject = await auth.finish(url, record.flow); }
          catch { throw new LicenceError(403, "sign_in_failed", "Sign-in failed. Try again with a verified account."); }
          const signedIn = typeof subject === "string" ? ledger.createSession(subject)
            : ledger.createSession(subject.subject, subject.emailKey);
          ledger.logout(token);
          return redirect(record.desktopSignIn ? `/desktop/sign-in?id=${record.desktopSignIn}` : "/account",
            [cookie("raqsh-auth", "", 0), cookie("raqsh-license", signedIn, 12 * 3600)]);
        }
        throw notFound();
      }

      if (method !== "POST" || request.headers.origin !== origin || !session) throw forbidden();
      const form = new URLSearchParams(await body(request, "application/x-www-form-urlencoded"));
      if (form.get("csrf") !== session.csrf || ledger.session(token)?.csrf !== session.csrf) throw forbidden();
      switch (path) {
        case "/account/checkout":
          if (!payments) throw notFound();
          if (!session.emailKey) return redirect("/auth/start");
          rate(offerRate, session.owner, 12, 10 * 60_000);
          ledger.beginCheckout(session.owner, session.emailKey, product, priceInCents);
          return redirect("/account/checkout");
        case "/desktop/sign-in":
          rate(approvalRate, session.owner, 12, 10 * 60_000);
          ledger.approveSignIn(form.get("signIn"), session.owner);
          return send(200, portal.page("Sign-in approved", "<p>Return to the Raqsh app to finish signing in.</p>"));
        case "/account/recover":
          rate(offerRate, session.owner, 12, 10 * 60_000);
          ledger.recoverPurchase(session.owner, form.get("reference")?.trim(), { verifyReceipt: true });
          return redirect("/account");
        case "/account/offline-licence": {
          rate(offerRate, session.owner, 12, 10 * 60_000);
          const licence = issuer.issue(ledger.offlineGrant(session.owner));
          return response.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Disposition": 'attachment; filename="raqsh-offline-licence.txt"',
          }).end(licence + "\n");
        }
        case "/account/redeem":
          rate(offerRate, session.owner, 12, 10 * 60_000);
          ledger.redeem(session.owner, form.get("code"));
          return redirect("/account?claimed=1");
        case "/account/delete": ledger.deleteAccount(session.owner); return redirect("/account", [cookie("raqsh-license", "", 0)]);
        case "/auth/logout": ledger.logout(token); return redirect("/account", [cookie("raqsh-license", "", 0)]);
        default: throw notFound();
      }
    } catch (error) {
      const failure = error instanceof LicenceError ? error : new LicenceError(500, "unavailable", "The licence service is temporarily unavailable.");
      if (!response.headersSent && !response.destroyed) {
        send(failure.status, api ? { code: failure.code, message: failure.message, ...failure.details }
          : portal.page("Raqsh licence", `<p>${portal.escape(failure.message)}</p>`));
      }
    }
  });
}

export function readOrigin(value) {
  const origin = new URL(value);
  if (origin.origin !== value || origin.protocol !== "https:") throw new Error("Configure a canonical HTTPS licence origin.");
  return value;
}

export async function configureAdmin(env, origin, subjectKey) {
  const options = [env.RAQSH_ADMIN_OIDC_ISSUER, env.RAQSH_ADMIN_OIDC_CLIENT_ID, env.RAQSH_ADMIN_OIDC_SECRET_FILE,
    env.RAQSH_ADMIN_SUBJECTS_FILE, env.RAQSH_ADMIN_REQUIRED_ACR];
  if (options.every((value) => !value)) return undefined;
  if (options.some((value) => !value) || env.RAQSH_ADMIN_OIDC_CLIENT_ID === env.RAQSH_OIDC_CLIENT_ID) {
    throw new Error("Configure a separate administrator OIDC client, allowlist and MFA assurance claim.");
  }
  const subjects = JSON.parse(readFileSync(env.RAQSH_ADMIN_SUBJECTS_FILE, "utf8"));
  if (!Array.isArray(subjects) || !subjects.length || subjects.length > 32
      || subjects.some((value) => typeof value !== "string" || !value.trim() || value.length > 256)) {
    throw new Error("Configure an administrator subject allowlist.");
  }
  return identity({ origin, issuer: env.RAQSH_ADMIN_OIDC_ISSUER, id: env.RAQSH_ADMIN_OIDC_CLIENT_ID,
    secret: readFileSync(env.RAQSH_ADMIN_OIDC_SECRET_FILE, "utf8").trim(), subjectKey,
    admin: { subjects: new Set(subjects), acr: env.RAQSH_ADMIN_REQUIRED_ACR } });
}

async function start(env) {
  const origin = readOrigin(env.RAQSH_LICENCE_ORIGIN);
  const ledger = new Entitlements(env.RAQSH_LICENCE_DB, origin);
  const issuer = signer(origin, createPrivateKey(readFileSync(env.RAQSH_LICENCE_SIGNER_FILE)));
  const subjectKey = decode(readFileSync(env.RAQSH_LICENCE_SUBJECT_KEY_FILE, "utf8").trim(), 32);
  const product = env.RAQSH_KOFI_URL ? koFiLink(env.RAQSH_KOFI_URL) : undefined;
  const payments = koFiPayments(env, product, subjectKey);
  const auth = await identity({ origin, issuer: env.RAQSH_OIDC_ISSUER, id: env.RAQSH_OIDC_CLIENT_ID,
    secret: readFileSync(env.RAQSH_OIDC_SECRET_FILE, "utf8").trim(), subjectKey, checkoutEmailKey: payments?.emailKey });
  const adminAuth = await configureAdmin(env, origin, subjectKey);
  if (env.RAQSH_HOLD_AFTER_RESTORE === "1") {
    throw new Error("Reconcile payments on the restored ledger, then run prepare-restored-ledger before reopening the service.");
  }
  ledger.transaction((now) => ledger.collect(now));
  const sweep = setInterval(() => {
    try { ledger.transaction((now) => ledger.collect(now)); }
    catch { process.stderr.write("Licence data cleanup failed.\n"); }
  }, 60 * 60_000);
  sweep.unref();
  const port = Number(env.PORT ?? 8342);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid licence service port.");
  const bind = env.RAQSH_LICENCE_BIND ?? "127.0.0.1";
  if (!["127.0.0.1", "0.0.0.0"].includes(bind)) throw new Error("Invalid licence service bind address.");
  const server = service({ origin, ledger, issuer, auth, adminAuth, product, payments, renewalKey: subjectKey, trustedProxy: env.RAQSH_TRUSTED_PROXY });
  server.listen(port, bind, () => console.log("Raqsh licence service ready."));
  process.once("SIGTERM", () => {
    clearInterval(sweep);
    server.close(() => ledger.db.close());
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  await start(process.env).catch(() => { process.stderr.write("Could not start the licence service. Check its configuration and secret files.\n"); process.exitCode = 1; });
}
