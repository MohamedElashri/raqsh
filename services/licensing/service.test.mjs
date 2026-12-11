import { strict as assert } from "node:assert";
import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup } from "node:sqlite";
import { test } from "node:test";
import { DAY, PAID_LEASE, TRIAL, TRIAL_LEASE, digest, opaque, signer } from "./protocol.mjs";
import { service } from "./server.mjs";
import { Entitlements } from "./store.mjs";

const origin = "https://licence.example.test";
const start = 1_800_000_000;
const install = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    key: publicKey.export({ format: "jwk" }).x,
    proof: (purpose, id, nonce) => sign(null, Buffer.from(`Raqsh licence proof v1\n${origin}\n${purpose}\n${id}\n${nonce}`), privateKey).toString("base64url"),
  };
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "raqsh-entitlement-test-"));
  const path = join(directory, "licences.sqlite");
  let now = start;
  const ledger = new Entitlements(path, origin, () => now);
  t.after(() => { ledger.db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { ledger, time: (seconds) => { now = start + seconds; }, path };
}

function activate(ledger, id, installation = install()) {
  const pairing = ledger.createPairing(installation.key);
  ledger.approvePairing(pairing.id, id);
  const proof = installation.proof("activate", pairing.id, pairing.id);
  const grant = ledger.finishPairing(pairing.id, proof);
  assert.deepEqual(ledger.finishPairing(pairing.id, proof), grant);
  return { ...installation, ...grant };
}

function renew(ledger, installation) {
  const nonce = ledger.challenge(installation.device);
  const proof = installation.proof("renew", installation.device, nonce);
  const grant = ledger.renew(installation.device, nonce, proof);
  assert.throws(() => ledger.renew(installation.device, nonce, proof), { code: "challenge_expired" });
  return grant;
}

test("three slots survive renewal, payment conversion, revocation and retries", (t) => {
  const { ledger, time } = fixture(t);
  const id = ledger.session(ledger.createSession("account-A")).owner;
  const other = ledger.session(ledger.createSession("account-B")).owner;
  const one = activate(ledger, id);
  assert.equal(one.exp, start + TRIAL_LEASE);
  assert.equal(one.trialEnd, start + TRIAL);
  time(DAY);
  const two = activate(ledger, id);
  const three = activate(ledger, id);
  assert.equal(two.trialEnd, one.trialEnd);
  assert.equal(activate(ledger, id, two).device, two.device);
  assert.throws(() => activate(ledger, other, two), { code: "installation_inactive" });
  assert.throws(() => activate(ledger, id), { code: "device_limit" });
  assert.throws(() => ledger.revoke(other, three.device), { code: "installation_inactive" });
  ledger.recordPurchase(id, "order-001");
  ledger.recordPurchase(id, "order-001");
  assert.throws(() => ledger.recordPurchase(other, "order-001"), { code: "purchase_conflict" });
  const paid = renew(ledger, one);
  assert.equal(paid.kind, "paid");
  assert.equal(paid.exp, start + DAY + PAID_LEASE);
  assert.equal(paid.device, one.device);
  assert.equal(ledger.revoke(id, one.device), paid.exp);
  assert.throws(() => ledger.challenge(one.device), { code: "installation_inactive" });
  time(DAY + PAID_LEASE - 1);
  assert.throws(() => activate(ledger, id), (error) => error.code === "device_limit" && error.details.availableAt === paid.exp);
  time(DAY + PAID_LEASE);
  assert.equal(activate(ledger, id).kind, "paid");
  assert.equal(ledger.account(id).devices.length, 3);
  ledger.refund("order-001");
  ledger.refund("order-001");
  assert.throws(() => renew(ledger, two), { code: "trial_expired" });
});

test("trial deadline, deletion retention and restore hold survive restart", (t) => {
  const { ledger, time, path } = fixture(t);
  const identity = "former-account";
  const session = ledger.createSession(identity);
  const id = ledger.session(session).owner;
  const first = activate(ledger, id);
  time(TRIAL - 1);
  assert.equal(renew(ledger, first).exp, start + TRIAL);
  ledger.deleteAccount(id);
  assert.equal(ledger.session(session), undefined);
  assert.throws(() => ledger.account(id), { code: "installation_inactive" });
  time(TRIAL);
  const resumed = ledger.session(ledger.createSession(identity)).owner;
  assert.equal(resumed, id);
  assert.throws(() => activate(ledger, resumed), { code: "trial_expired" });
  ledger.deleteAccount(id);
  time(TRIAL + 91 * DAY);
  const recreated = ledger.session(ledger.createSession(identity)).owner;
  assert.notEqual(recreated, id);
  ledger.hold(start + TRIAL + 91 * DAY + PAID_LEASE);
  const restored = new Entitlements(path, origin, () => start + TRIAL + 91 * DAY);
  t.after(() => restored.db.close());
  assert.throws(() => activate(restored, recreated), { code: "issuance_paused" });
});

test("recovery of a deleted account purchase respects its outstanding offline grant", (t) => {
  const { ledger, time } = fixture(t);
  const from = ledger.session(ledger.createSession("deleted-user")).owner;
  const to = ledger.session(ledger.createSession("verified-replacement")).owner;
  ledger.recordPurchase(from, "paid-order");
  const paid = activate(ledger, from);
  ledger.deleteAccount(from);
  assert.throws(() => ledger.recoverPurchase(to, "paid-order"), { code: "device_hold" });
  time(paid.exp - start);
  ledger.recoverPurchase(to, "paid-order");
  assert.equal(activate(ledger, to).kind, "paid");
});

test("a restored backup can hold issuance until unrecorded paid grants expire", async (t) => {
  const { ledger, path } = fixture(t);
  const owner = ledger.session(ledger.createSession("backup-owner")).owner;
  ledger.recordPurchase(owner, "backup-order");
  activate(ledger, owner);
  const backupPath = join(path, "../stale.sqlite");
  await backup(ledger.db, backupPath);
  const outstanding = activate(ledger, owner);
  activate(ledger, owner);
  let now = start;
  const restored = new Entitlements(backupPath, origin, () => now);
  try {
    assert.equal(restored.account(owner).devices.length, 1);
    restored.hold(now + PAID_LEASE);
    assert.throws(() => activate(restored, owner), { code: "issuance_paused" });
    now = outstanding.exp - 1;
    assert.throws(() => activate(restored, owner), { code: "issuance_paused" });
    now = outstanding.exp;
    assert.equal(activate(restored, owner).kind, "paid");
  } finally { restored.db.close(); }
});

test("extensions and complimentary grants preserve the deadline and three reserved devices", (t) => {
  const { ledger, time } = fixture(t);
  const id = ledger.session(ledger.createSession("promoted-account")).owner;
  ledger.extendTrial(id, 12);
  const first = activate(ledger, id);
  assert.equal(first.trialEnd, start + 40 * DAY);
  ledger.extendTrial(id, 7);
  assert.equal(renew(ledger, first).trialEnd, start + 47 * DAY);
  ledger.grantCourtesy(id, 2);
  const paid = renew(ledger, first);
  assert.equal(paid.kind, "paid");
  assert.equal(paid.exp, start + 2 * DAY);
  activate(ledger, id);
  activate(ledger, id);
  ledger.revokeCourtesy(id);
  assert.equal(renew(ledger, first).kind, "trial");
  ledger.revoke(id, first.device);
  assert.throws(() => activate(ledger, id), { code: "device_limit" });
  time(TRIAL_LEASE);
  assert.equal(activate(ledger, id).trialEnd, start + 47 * DAY);
});

test("HTTP activation uses browser approval, permits only three simultaneous requests and signs grants", async (t) => {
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
  const server = service({ origin, ledger, issuer, auth });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const api = (path, data) => fetch(`${address}/v1/${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const request = (path, options) => fetch(`${address}${path}`, { redirect: "manual", ...options });
  const invalid = await api("pairings", { key: install().key, board: "private" });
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
  const form = (pairing, requestOrigin = origin) => request("/activate", { method: "POST", headers: {
    cookie: activeCookie, Origin: requestOrigin, "Content-Type": "application/x-www-form-urlencoded",
  }, body: new URLSearchParams({ csrf, pairing }) });
  const entrants = await Promise.all(Array.from({ length: 4 }, async () => {
    const device = install();
    const response = await api("pairings", { key: device.key });
    assert.equal(response.status, 201);
    return { device, pairing: await response.json() };
  }));
  const complete = ({ device, pairing }) => api("pairings/complete", { id: pairing.id, proof: device.proof("activate", pairing.id, pairing.id) });
  assert.equal((await complete(entrants[0])).status, 202);
  assert.equal((await form(entrants[0].pairing.id, "https://untrusted.example")).status, 403);
  for (const { pairing } of entrants) assert.equal((await form(pairing.id)).status, 200);
  const results = await Promise.all(entrants.map(complete));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 200, 200, 409]);
  for (const [index, result] of results.entries()) {
    const body = await result.json();
    if (result.status === 409) { assert.equal(body.code, "device_limit"); continue; }
    const [header, payload, proof] = body.grant.split(".");
    const grant = JSON.parse(Buffer.from(payload, "base64url"));
    assert.equal(grant.cnf, digest(Buffer.from(entrants[index].device.key, "base64url")));
    assert.equal(grant.iss, origin);
    assert.equal(grant.exp, start + TRIAL_LEASE);
    assert.ok(verify(null, Buffer.from(`${header}.${payload}`), createPublicKey(privateKey), Buffer.from(proof, "base64url")));
    assert.deepEqual(await (await complete(entrants[index])).json(), body);
  }
});

test("a pending customer form cannot commit after logout and health requires the ledger", async (t) => {
  const { ledger } = fixture(t);
  const issuer = signer(origin, generateKeyPairSync("ed25519").privateKey);
  const token = ledger.createSession("logout-race");
  const { owner, csrf } = ledger.session(token);
  const device = activate(ledger, owner);
  const server = service({ origin, ledger, issuer });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  const headers = { Cookie: `__Host-raqsh-license=${token}`, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" };
  const started = new Promise((resolve) => server.once("request", resolve));
  let finish;
  const pending = new Promise((resolve, reject) => {
    const delayed = httpRequest(`${address}/account/revoke`, { method: "POST", headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    delayed.on("error", reject);
    finish = () => delayed.end(new URLSearchParams({ csrf, device: device.device }).toString());
    delayed.flushHeaders();
  });
  await started;
  try {
    assert.equal((await fetch(`${address}/auth/logout`, {
      method: "POST", redirect: "manual", headers, body: new URLSearchParams({ csrf }),
    })).status, 303);
  } finally { finish(); }
  assert.equal(await pending, 403);
  assert.equal(ledger.account(owner).devices[0].revoked, null);
  assert.equal((await fetch(`${address}/health`)).status, 200);
  ledger.db.prepare("DELETE FROM control WHERE id=1").run();
  assert.equal((await fetch(`${address}/health`)).status, 503);
});

test("only the configured direct proxy can supply a rate-limit client address", async (t) => {
  const { ledger } = fixture(t);
  const issuer = signer(origin, generateKeyPairSync("ed25519").privateKey);
  const auth = { async begin() { return { url: `${origin}/synthetic` }; } };
  for (const trustedProxy of ["127.0.0.1", "192.0.2.9"]) {
    const server = service({ origin, ledger, issuer, auth, trustedProxy });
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
