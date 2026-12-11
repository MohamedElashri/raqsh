import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { DAY, PAID_LEASE, opaque, signer } from "./protocol.mjs";
import { service } from "./server.mjs";
import { Entitlements } from "./store.mjs";

const origin = "https://licence.example.test";
const moment = 1_800_000_000;
const readCookie = (response, index = 0) => response.headers.getSetCookie()[index].split(";")[0];

test("administrator sessions, CSRF, replay protection and browser operations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "raqsh-admin-test-"));
  const ledger = new Entitlements(join(root, "licences.sqlite"), origin, () => moment);
  const customer = ledger.createSession("customer");
  const account = ledger.session(customer);
  const owner = account.owner;
  const second = ledger.session(ledger.createSession("other-customer")).owner;
  const { privateKey } = generateKeyPairSync("ed25519");
  const issuer = signer(origin, privateKey);
  let state;
  const adminAuth = {
    async begin() { state = opaque(); return { state, url: `${origin}/fixture-admin` }; },
    async finish(url, flow) {
      if (url.searchParams.get("state") !== flow.state || url.searchParams.get("access") !== "approved") throw Error("Denied");
      return "verified-administrator";
    },
  };
  const app = service({ origin, ledger, issuer, adminAuth });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => app.close(resolve));
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${app.address().port}`;
  const get = (path, cookie = "") => fetch(`${base}${path}`, { redirect: "manual", headers: { cookie } });
  const post = (path, cookie, values, from = origin) => fetch(`${base}${path}`, {
    method: "POST", redirect: "manual", headers: { cookie, Origin: from, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values),
  });
  const customerCookie = `__Host-raqsh-license=${customer}`;
  assert.match(await (await get(`/admin?q=${owner}`, customerCookie)).text(), /Sign in with administrator MFA/u);
  assert.equal((await post("/admin/purchase", customerCookie, { csrf: account.csrf })).status, 403);
  const refused = await get("/admin/auth/start");
  assert.equal((await get(`/admin/auth/callback?access=denied&state=${state}`, readCookie(refused))).status, 403);
  assert.equal((await get(`/admin/auth/callback?access=approved&state=${state}`, readCookie(refused))).status, 403);
  const start = await get("/admin/auth/start");
  const auth = await get(`/admin/auth/callback?access=approved&state=${state}`, readCookie(start));
  assert.equal(auth.status, 303);
  assert.match(auth.headers.getSetCookie()[1], /__Host-raqsh-admin=.*HttpOnly; SameSite=Lax; Max-Age=900; Secure/u);
  const adminCookie = readCookie(auth, 1);
  const dashboard = await get(`/admin?q=${owner}`, adminCookie);
  assert.equal(dashboard.headers.get("referrer-policy"), "same-origin");
  assert.equal(dashboard.headers.get("cache-control"), "no-store");
  const html = await dashboard.text();
  assert.match(html, /Recent administrator actions/u);
  assert.ok(html.includes(owner));
  const csrf = html.match(/name="csrf" value="([^"]+)"/u)[1];
  const parameters = (extra) => ({ csrf, request: opaque(), q: owner, account: owner, reason: "Operator QA", ...extra });
  const action = (path, data) => post(`/admin/${path}`, adminCookie, parameters(data));
  assert.equal((await post("/admin/purchase", adminCookie, parameters({ reference: "order-1" }), "null")).status, 403);
  assert.equal((await post("/admin/purchase", adminCookie, parameters({ csrf: account.csrf, reference: "order-1" }))).status, 403);
  assert.equal((await action("purchase", { reference: "order-1" })).status, 303);
  assert.equal(ledger.account(owner).paid, true);
  const foundOrder = await (await get("/admin?q=order-1", adminCookie)).text();
  assert.ok(foundOrder.includes(owner));
  assert.match(foundOrder, /Record a refund/u);
  assert.equal((await action("refund", { reference: "order-1" })).status, 400);
  assert.equal((await action("refund", { reference: "order-1", confirm: "yes" })).status, 303);
  assert.equal(ledger.account(owner).paid, false);
  const request = parameters({ days: "9" });
  assert.equal((await post("/admin/extend", adminCookie, request)).status, 303);
  assert.equal((await post("/admin/extend", adminCookie, request)).status, 303);
  assert.equal((await post("/admin/extend", adminCookie, { ...request, days: "10" })).status, 400);
  assert.equal(ledger.db.prepare("SELECT extra FROM trial_adjustment WHERE owner=?").get(owner).extra, 9 * DAY);
  assert.equal((await action("courtesy", { days: "" })).status, 303);
  assert.deepEqual({ ...ledger.account(owner).courtesy }, { expiry: null });
  assert.equal((await action("revoke-courtesy", { confirm: "yes" })).status, 303);
  assert.equal(ledger.account(owner).courtesy, undefined);
  const purchaseOffer = { kind: "discount", amount: "20", code: "SALE2026", claims: "2", expiry: "", checkout: "https://ko-fi.com/s/test?offer=SALE2026" };
  assert.equal((await action("create-offer", { ...purchaseOffer, checkout: "https://ko-fi.com.example.test/foo" })).status, 400);
  assert.equal((await action("create-offer", purchaseOffer)).status, 303);
  assert.equal((await post("/account/redeem", customerCookie, { csrf: account.csrf, code: "sale2026" })).status, 303);
  const offered = await (await get("/account?claimed=1", customerCookie)).text();
  assert.match(offered, /20% discount/u);
  assert.ok(offered.includes(purchaseOffer.checkout));
  assert.equal(ledger.account(owner).paid, false);
  assert.equal((await action("disable-offer", { code: "SALE2026" })).status, 303);
  assert.equal(ledger.account(owner).checkout, undefined);
  assert.equal((await action("create-offer", { kind: "courtesy", amount: "2", code: "FREE2", claims: "1", expiry: "" })).status, 303);
  assert.equal((await post("/account/redeem", customerCookie, { csrf: account.csrf, code: "free2" })).status, 303);
  assert.equal(ledger.account(owner).courtesy.expiry, moment + 2 * DAY);
  assert.throws(() => ledger.redeem(second, "free2"), { code: "offer_limit" });
  assert.equal(ledger.redeem(owner, "free2"), "courtesy");
  assert.equal(ledger.account(owner).courtesy.expiry, moment + 2 * DAY);
  assert.equal((await action("purchase", { account: second, reference: "recovery-order" })).status, 303);
  assert.equal((await action("delete-account", { account: second, confirm: "yes" })).status, 303);
  assert.equal((await action("recover", { reference: "recovery-order", confirm: "yes" })).status, 303);
  assert.equal(ledger.account(owner).paid, true);

  assert.equal((await post("/admin/backup", customerCookie, { csrf: account.csrf })).status, 403);
  const backup = await action("backup", { confirm: "yes" });
  assert.match(backup.headers.get("content-disposition"), /attachment/u);
  const path = join(root, "downloaded.sqlite");
  writeFileSync(path, Buffer.from(await backup.arrayBuffer()));
  const snapshot = new DatabaseSync(path, { readOnly: true });
  assert.equal(snapshot.prepare("SELECT count(*) AS total FROM admin_action WHERE action='extend'").get().total, 1);
  assert.equal(snapshot.prepare("PRAGMA quick_check").get().quick_check, "ok");
  snapshot.close();
  assert.equal((await action("hold", { confirm: "yes" })).status, 303);
  assert.equal(ledger.adminView().hold, moment + PAID_LEASE);
  assert.equal(ledger.session(customer), undefined);
  assert.equal((await post("/admin/logout", adminCookie, { csrf })).status, 303);
  assert.equal((await action("purchase", { reference: "blocked" })).status, 403);
});
