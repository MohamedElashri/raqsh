import { strict as assert } from "node:assert";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { test } from "node:test";
import { DAY, PAID_LEASE, TRIAL, TRIAL_LEASE, digest, opaque, renewalProof, signer } from "./protocol.mjs";
import { service } from "./server.mjs";
import { Entitlements } from "./store.mjs";

const origin = "https://licence.example.test";
const start = 1_800_000_000;
const renewalKey = Buffer.alloc(32, 7);

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "raqsh-entitlement-test-"));
  const path = join(directory, "licences.sqlite");
  let now = start;
  const ledger = new Entitlements(path, origin, () => now);
  t.after(() => { ledger.db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { ledger, time: (seconds) => { now = start + seconds; }, path };
}

function signIn(ledger, owner) {
  const secret = opaque();
  const flow = ledger.createSignIn(digest(secret));
  ledger.approveSignIn(flow.id, owner);
  const result = ledger.finishSignIn(flow.id, secret, renewalKey);
  assert.deepEqual(ledger.finishSignIn(flow.id, secret, renewalKey), result);
  return { ...result.grant, renewal: result.renewal };
}

function renew(ledger, { renewal }) {
  return ledger.renew(renewal, renewalKey);
}

test("unlimited sign-ins share one trial and paid entitlement for the same person", (t) => {
  const { ledger, time } = fixture(t);
  const owner = ledger.session(ledger.createSession("account-A")).owner;
  const other = ledger.session(ledger.createSession("account-B")).owner;
  const first = signIn(ledger, owner);
  assert.equal(first.exp, start + TRIAL_LEASE);
  assert.equal(first.trialEnd, start + TRIAL);
  time(DAY);
  for (let count = 0; count < 10; count++) {
    const next = signIn(ledger, owner);
    assert.equal(next.trialEnd, first.trialEnd);
    assert.equal(next.renewal, first.renewal);
  }
  const separate = signIn(ledger, other);
  assert.notEqual(separate.renewal, first.renewal);
  assert.equal(separate.trialEnd, start + DAY + TRIAL);
  assert.throws(() => ledger.renew(other + first.renewal.slice(36), renewalKey), { code: "account_sign_in_required" });
  assert.notDeepEqual(renewalProof(renewalKey, origin, owner, "original"), renewalProof(renewalKey, origin, owner, "restored"));
  assert.notDeepEqual(renewalProof(renewalKey, origin, owner, ""), renewalProof(renewalKey, "https://other.example.test", owner, ""));

  ledger.recordPurchase(owner, "order-001");
  ledger.recordPurchase(owner, "order-001");
  assert.throws(() => ledger.recordPurchase(other, "order-001"), { code: "purchase_conflict" });
  const paid = renew(ledger, first);
  assert.equal(paid.kind, "paid");
  assert.equal(paid.exp, start + DAY + PAID_LEASE);
  assert.deepEqual(Object.keys(paid).sort(), ["exp", "iat", "kind", "sub", "trialEnd"]);
  assert.equal(renew(ledger, separate).kind, "trial");
  time(DAY + PAID_LEASE);
  assert.equal(signIn(ledger, owner).kind, "paid");
  ledger.refund("order-001");
  ledger.refund("order-001");
  assert.equal(renew(ledger, first).kind, "trial_ended");
});

test("desktop sign-in needs its private secret, expires, and cannot switch accounts", (t) => {
  const { ledger, time } = fixture(t);
  const owner = ledger.session(ledger.createSession("first-person")).owner;
  const other = ledger.session(ledger.createSession("second-person")).owner;
  const secret = opaque();
  const flow = ledger.createSignIn(digest(secret));
  assert.equal(ledger.finishSignIn(flow.id, secret, renewalKey), null);
  ledger.approveSignIn(flow.id, owner);
  assert.throws(() => ledger.approveSignIn(flow.id, other), { code: "account_sign_in_required" });
  assert.throws(() => ledger.finishSignIn(flow.id, opaque(), renewalKey), { code: "account_sign_in_required" });
  assert.equal(ledger.finishSignIn(flow.id, secret, renewalKey).grant.sub, owner);
  time(flow.expiresAt - start);
  assert.throws(() => ledger.finishSignIn(flow.id, secret, renewalKey), { code: "sign_in_expired" });
});

test("trial deadline and deletion retention survive restart", (t) => {
  const { ledger, time, path } = fixture(t);
  const identity = "former-account";
  const session = ledger.createSession(identity);
  const id = ledger.session(session).owner;
  const first = signIn(ledger, id);
  time(TRIAL - 1);
  assert.equal(renew(ledger, first).exp, start + TRIAL);
  ledger.deleteAccount(id);
  assert.equal(ledger.session(session), undefined);
  assert.throws(() => ledger.account(id), { code: "account_sign_in_required" });
  time(TRIAL);
  const resumed = ledger.session(ledger.createSession(identity)).owner;
  assert.equal(resumed, id);
  assert.throws(() => renew(ledger, first), { code: "account_sign_in_required" });
  assert.equal(signIn(ledger, resumed).kind, "trial_ended");
  ledger.deleteAccount(id);
  time(TRIAL + 91 * DAY);
  const recreated = ledger.session(ledger.createSession(identity)).owner;
  assert.notEqual(recreated, id);
  const restored = new Entitlements(path, origin, () => start + TRIAL + 91 * DAY);
  t.after(() => restored.db.close());
  assert.equal(signIn(restored, recreated).kind, "trial");
});

test("receipt recovery restores a paid purchase after account cleanup and rejects a different identity", async (t) => {
  const { ledger, time } = fixture(t);
  const from = ledger.session(ledger.createSession("deleted-user")).owner;
  const otherToken = ledger.createSession("someone-else");
  const other = ledger.session(otherToken).owner;
  ledger.recordPurchase(from, "paid-order");
  const old = signIn(ledger, from);
  ledger.deleteAccount(from);
  assert.throws(() => renew(ledger, old), { code: "account_sign_in_required" });
  time(90 * DAY);
  const token = ledger.createSession("deleted-user");
  const to = ledger.session(token).owner;
  assert.notEqual(from, to);
  assert.equal(ledger.account(to).paid, false);

  const issuer = signer(origin, generateKeyPairSync("ed25519").privateKey);
  const server = service({ origin, ledger, issuer, renewalKey });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = (identity, reference, requestOrigin = origin) => fetch(
    `http://127.0.0.1:${server.address().port}/account/recover`, {
      method: "POST", redirect: "manual", headers: { Cookie: `__Host-raqsh-license=${identity}`, Origin: requestOrigin },
      body: new URLSearchParams({ reference, csrf: ledger.session(identity).csrf }),
    });
  assert.equal((await post(ledger.createSession("someone-else"), "paid-order")).status, 409);
  assert.equal((await post(token, "bad-receipt")).status, 409);
  assert.equal((await post(token, "paid-order", "https://other.example.test")).status, 403);
  const restored = await post(token, "paid-order");
  assert.equal(restored.status, 303);
  assert.equal(restored.headers.get("location"), "/account");
  assert.equal((await post(token, "paid-order")).status, 303);
  assert.equal(ledger.account(other).paid, false);
  assert.equal(signIn(ledger, to).kind, "paid");
});

test("migration preserves purchases, trial dates and outstanding grants while removing registrations", (t) => {
  const { ledger, path } = fixture(t);
  const owner = ledger.session(ledger.createSession("legacy-account")).owner;
  const to = ledger.session(ledger.createSession("verified-replacement")).owner;
  signIn(ledger, owner);
  ledger.recordPurchase(owner, "legacy-order");
  const expiry = start + PAID_LEASE;
  const old = new DatabaseSync(path);
  try {
    old.exec(`ALTER TABLE account DROP COLUMN grant_end;
      ALTER TABLE account DROP COLUMN renewal_epoch;
      ALTER TABLE purchase DROP COLUMN receipt_proof;
      ALTER TABLE control DROP COLUMN retired;
      CREATE TABLE device (id TEXT PRIMARY KEY, owner TEXT REFERENCES account(id), grant_end INTEGER);
      CREATE TABLE challenge (device TEXT REFERENCES device(id));
      CREATE TABLE pairing (device TEXT REFERENCES device(id));`);
    old.prepare("INSERT INTO device VALUES ('legacy-device', ?, ?)").run(owner, expiry);
    old.exec("INSERT INTO challenge VALUES ('legacy-device'); INSERT INTO pairing VALUES ('legacy-device');");
  } finally { old.close(); }
  for (let attempt = 0; attempt < 2; attempt++) {
    const migrated = new Entitlements(path, origin, () => start);
    try {
      assert.equal(migrated.account(owner).trialEnd, start + TRIAL);
      assert.equal(migrated.account(owner).paid, true);
      assert.ok(migrated.db.prepare("SELECT receipt_proof FROM purchase WHERE reference=?").get("legacy-order").receipt_proof);
      assert.equal(migrated.db.prepare("SELECT grant_end FROM account WHERE id=?").get(owner).grant_end, expiry);
      assert.equal(migrated.db.prepare("SELECT count(*) AS total FROM sqlite_schema WHERE name IN ('device','challenge','pairing')").get().total, 0);
    } finally { migrated.db.close(); }
  }
  ledger.deleteAccount(owner);
  ledger.recoverPurchase(to, "legacy-order");
  assert.equal(signIn(ledger, to).kind, "paid");
});

test("reconciled restore rotates renewal credentials and allows paid sign-in immediately", async (t) => {
  const { ledger, path } = fixture(t);
  const owner = ledger.session(ledger.createSession("backup-owner")).owner;
  ledger.recordPurchase(owner, "backup-order");
  const outstanding = signIn(ledger, owner);
  const backupPath = join(path, "../stale.sqlite");
  await backup(ledger.db, backupPath);
  const restored = new Entitlements(backupPath, origin, () => start);
  try {
    restored.prepareRestore();
    assert.throws(() => renew(restored, outstanding), { code: "account_sign_in_required" });
    assert.equal(signIn(restored, owner).kind, "paid");
  } finally { restored.db.close(); }
});

test("expired trial sign-in stays read-only and can renew after payment", (t) => {
  const { ledger, time } = fixture(t);
  const owner = ledger.session(ledger.createSession("expired")).owner;
  assert.equal(signIn(ledger, owner).trialEnd, start + TRIAL);
  // Prototype adjustments and complimentary access cannot issue new editing grants.
  ledger.db.prepare("INSERT INTO trial_adjustment (owner, extra) VALUES (?, ?)").run(owner, 30 * DAY);
  ledger.db.prepare("INSERT INTO courtesy (owner, expiry) VALUES (?, NULL)").run(owner);
  time(TRIAL);
  const expired = signIn(ledger, owner);
  assert.equal(expired.kind, "trial_ended");
  assert.equal(expired.trialEnd, start + TRIAL);
  assert.equal(expired.exp, null);
  assert.throws(() => ledger.createOffer({ code: "FREE", amount: 100, maxClaims: null, expiry: null,
    checkout: "https://ko-fi.com/s/example" }), { code: "invalid_request" });
  ledger.recordPurchase(owner, "expired-order");
  assert.equal(renew(ledger, expired).kind, "paid");
});

test("HTTP sign-in uses browser approval and signs personal grants for every app", async (t) => {
  const { ledger } = fixture(t);
  const { privateKey } = generateKeyPairSync("ed25519");
  const issuer = signer(origin, privateKey);
  const auth = {
    async begin() { return { url: `${origin}/synthetic`, state: opaque() }; },
    async finish(url, flow) {
      assert.equal(url.searchParams.get("state"), flow.state);
      return "verified-browser-subject";
    },
  };
  const server = service({ origin, ledger, issuer, renewalKey, auth });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const api = (path, data) => fetch(`${address}/v1/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const request = (path, options) => fetch(`${address}${path}`, { redirect: "manual", ...options });
  const invalid = await api("sign-ins", { secretHash: digest(opaque()), board: "private" });
  assert.equal(invalid.status, 400);
  const boot = await request("/auth/start");
  const pending = boot.headers.getSetCookie()[0].split(";")[0];
  assert.match(boot.headers.getSetCookie()[0], /HttpOnly; SameSite=Lax.*Secure/u);
  assert.equal((await request("/auth/callback?state=invalid")).status, 403);
  // The injected identity adapter returns the state it issued, exactly as the real OIDC callback does.
  const verified = await request("/auth/start");
  const cookie = verified.headers.getSetCookie()[0].split(";")[0];
  assert.notEqual(cookie, pending);
  assert.equal((await request("/auth/callback?state=invalid", { headers: { cookie } })).status, 403);
  let state;
  auth.begin = async () => { state = opaque(); return { url: `${origin}/synthetic`, state }; };
  const signed = await request("/auth/start");
  const callback = await request(`/auth/callback?state=${state}`, { headers: { cookie: signed.headers.getSetCookie()[0].split(";")[0] } });
  assert.equal(callback.status, 303);
  const activeCookie = callback.headers.getSetCookie()[1].split(";")[0];
  const account = await (await request("/account", { headers: { cookie: activeCookie } })).text();
  const csrf = account.match(/name="csrf" value="([^"]+)"/u)[1];
  const form = (signIn, requestOrigin = origin) => request("/desktop/sign-in", { method: "POST", headers: {
    cookie: activeCookie, Origin: requestOrigin, "Content-Type": "application/x-www-form-urlencoded",
  }, body: new URLSearchParams({ csrf, signIn }) });
  const entrants = await Promise.all(Array.from({ length: 5 }, async () => {
    const secret = opaque();
    const response = await api("sign-ins", { secretHash: digest(secret) });
    assert.equal(response.status, 201);
    return { secret, flow: await response.json() };
  }));
  const complete = ({ secret, flow }) => api("sign-ins/complete", { id: flow.id, secret });
  const { flow } = entrants[0];
  const browserPage = await request(new URL(flow.url).pathname + "?id=" + flow.id, { headers: { cookie: activeCookie } });
  assert.match(await browserPage.text(), new RegExp(flow.code));
  assert.equal((await complete(entrants[0])).status, 202);
  assert.equal((await form(flow.id, "https://untrusted.example")).status, 403);
  for (const { flow } of entrants) assert.equal((await form(flow.id)).status, 200);
  assert.equal((await complete({ flow, secret: opaque() })).status, 403);
  const results = await Promise.all(entrants.map(complete));
  assert.deepEqual(results.map((result) => result.status), [200, 200, 200, 200, 200]);
  const grants = await Promise.all(results.map((result) => result.json()));
  const [body] = grants;
  assert.ok(grants.every((result) => result.renewal === body.renewal));
  const [header, payload, signature] = body.grant.split(".");
  const grant = JSON.parse(Buffer.from(payload, "base64url"));
  assert.equal(grant.v, 3);
  assert.equal(grant.iss, origin);
  assert.equal(grant.exp, start + TRIAL_LEASE);
  assert.equal(grant.device, undefined);
  assert.equal(grant.cnf, undefined);
  assert.ok(verify(null, Buffer.from(`${header}.${payload}`), createPublicKey(privateKey), Buffer.from(signature, "base64url")));
  assert.deepEqual(await (await api("renew", { renewal: body.renewal })).json(), { grant: body.grant });
});

test("a pending customer form cannot commit after logout and health requires the ledger", async (t) => {
  const { ledger } = fixture(t);
  const issuer = signer(origin, generateKeyPairSync("ed25519").privateKey);
  const token = ledger.createSession("logout-race");
  const { csrf } = ledger.session(token);
  const flow = ledger.createSignIn(digest(opaque()));
  const server = service({ origin, ledger, issuer, renewalKey });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const headers = { Cookie: `__Host-raqsh-license=${token}`, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" };
  const started = new Promise((resolve) => server.once("request", resolve));
  let finish;
  const pending = new Promise((resolve, reject) => {
    const delayed = httpRequest(`${address}/desktop/sign-in`, { method: "POST", headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    delayed.on("error", reject);
    finish = () => delayed.end(new URLSearchParams({ csrf, signIn: flow.id }).toString());
    delayed.flushHeaders();
  });
  await started;
  try {
    assert.equal((await fetch(`${address}/auth/logout`, {
      method: "POST", redirect: "manual", headers, body: new URLSearchParams({ csrf }),
    })).status, 303);
  } finally { finish(); }
  assert.equal(await pending, 403);
  assert.equal(ledger.signIn(flow.id).owner, null);
  assert.equal((await fetch(`${address}/health`)).status, 200);
  ledger.db.prepare("DELETE FROM control WHERE id=1").run();
  assert.equal((await fetch(`${address}/health`)).status, 503);
});

test("only the configured direct proxy can supply a rate-limit client address", async (t) => {
  const { ledger } = fixture(t);
  const issuer = signer(origin, generateKeyPairSync("ed25519").privateKey);
  const auth = { async begin() { return { url: `${origin}/synthetic` }; } };
  for (const trustedProxy of ["127.0.0.1", "192.0.2.9"]) {
    const server = service({ origin, ledger, issuer, renewalKey, auth, trustedProxy });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const signIn = (address) => fetch(`http://127.0.0.1:${server.address().port}/auth/start`, {
        redirect: "manual", headers: { "X-Raqsh-Client-IP": address },
      });
      for (let count = 0; count < 60; count++) assert.equal((await signIn("198.51.100.1")).status, 303);
      assert.equal((await signIn("198.51.100.1")).status, 429);
      assert.equal((await signIn("198.51.100.2")).status, trustedProxy === "127.0.0.1" ? 303 : 429);
      assert.equal((await signIn("198.51.100.2, 198.51.100.3")).status, trustedProxy === "127.0.0.1" ? 400 : 429);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  }
});
