import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { koFiPayments, priceInCents } from "./kofi.mjs";
import { opaque, signer } from "./protocol.mjs";
import { service } from "./server.mjs";
import { withSnapshot } from "./snapshot.mjs";
import { Entitlements } from "./store.mjs";

test("Ko-fi confirms a checkout for the verified owner and preserves existing device slots", async (t) => {
  const origin = "https://licence.example.test";
  const product = "https://ko-fi.com/s/example";
  const directory = mkdtempSync(join(tmpdir(), "raqsh-kofi-test-"));
  const file = join(directory, "token");
  const verificationToken = opaque();
  writeFileSync(file, verificationToken, { mode: 0o600 });
  let now = 1_800_000_000;
  const ledger = new Entitlements(join(directory, "licences.sqlite"), origin, () => now);
  const key = Buffer.alloc(32, 7);
  const settings = { RAQSH_KOFI_WEBHOOK_TOKEN_FILE: file, RAQSH_KOFI_PRODUCT_CODE: "example" };
  assert.throws(() => koFiPayments({}, product, key), /webhook token file/u);
  assert.throws(() => koFiPayments(settings, undefined, key), /product URL/u);
  const payments = koFiPayments(settings, product, key);
  const email = "buyer@example.test";
  const ownerKey = payments.emailKey(email);
  const auth = {
    async begin() { return { url: origin + "/fixture" }; },
    async finish() { return { subject: "checkout-buyer", emailKey: ownerKey }; },
  };
  const customerIssuer = signer(origin, generateKeyPairSync("ed25519").privateKey);
  const server = service({ origin, ledger, issuer: customerIssuer, auth, product, payments });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    ledger.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = (result, slot = 0) => result.headers.getSetCookie()[slot].split(";")[0];
  const get = (path, session = "") => fetch(base + path, { headers: { Cookie: session }, redirect: "manual" });
  const flow = await get("/auth/start");
  const authenticated = await get("/auth/callback", cookie(flow));
  assert.equal(authenticated.status, 303);
  const customer = cookie(authenticated, 1);
  const account = await (await get("/account", customer)).text();
  const csrf = account.match(/name="csrf" value="([^"]+)"/u)[1];
  const owner = ledger.session(customer.split("=")[1]).owner;
  const newCheckout = (requestOrigin = origin) => fetch(base + "/account/checkout", {
    method: "POST", redirect: "manual", headers: { Cookie: customer, Origin: requestOrigin },
    body: new URLSearchParams({ csrf }),
  });
  const webhook = async (overrides = {}) => {
    const payload = { verification_token: verificationToken, type: "Shop Order", is_subscription_payment: false,
      kofi_transaction_id: randomUUID(), email, shop_items: [{ direct_link_code: "example" }],
      amount: "10.00", currency: "USD", timestamp: new Date(now * 1000).toISOString(), ...overrides };
    return { id: payload.kofi_transaction_id, response: await fetch(base + "/webhooks/kofi", {
      method: "POST", body: new URLSearchParams({ data: JSON.stringify(payload) }),
    }) };
  };
  const status = async () => (await (await get("/account/checkout/status", customer)).json()).status;
  const activation = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pairing = ledger.createPairing(publicKey.export({ format: "jwk" }).x);
    ledger.approvePairing(pairing.id, owner);
    const proof = (purpose, id, nonce) => sign(null, Buffer.from(
      `Raqsh licence proof v1\n${origin}\n${purpose}\n${id}\n${nonce}`), privateKey).toString("base64url");
    return { grant: ledger.finishPairing(pairing.id, proof("activate", pairing.id, pairing.id)), proof };
  };
  const { grant, proof } = activation();
  activation();
  activation();
  assert.equal(grant.kind, "trial");
  assert.equal((await get("/account/checkout/status")).status, 401);
  assert.equal(await status(), "closed");
  assert.equal((await newCheckout("https://untrusted.example.test")).status, 403);
  const matched = await newCheckout();
  assert.equal(matched.headers.get("location"), "/account/checkout");
  assert.equal(await status(), "pending");
  const pending = await get("/account/checkout", customer);
  assert.match(await pending.text(), /same email address at Ko-fi/u);
  assert.match(pending.headers.get("content-security-policy"), /script-src 'self'; connect-src 'self'/u);
  assert.match((await get("/account/checkout.js")).headers.get("content-type"), /text\/javascript/u);

  const second = ledger.session(ledger.createSession("different-account", ownerKey)).owner;
  assert.throws(() => ledger.beginCheckout(second, ownerKey, product, priceInCents), { code: "checkout_in_progress" });
  await withSnapshot(ledger.db, (path) => {
    const snapshot = new DatabaseSync(path, { readOnly: true });
    try {
      for (const table of ["checkout_identity", "checkout_intent"]) {
        assert.equal(snapshot.prepare(`SELECT count(*) AS total FROM ${table}`).get().total, 0);
      }
    } finally { snapshot.close(); }
  });
  const wrongToken = await webhook({ verification_token: opaque() });
  assert.equal(wrongToken.response.status, 403);
  assert.equal((await webhook({ type: "Donation" })).response.status, 200);
  assert.equal((await webhook({ shop_items: [{ direct_link_code: "other" }] })).response.status, 200);
  const rejected = await Promise.all([
    webhook({ email: "different@example.test" }),
    webhook({ amount: "8.00" }),
    webhook({ currency: "EUR" }),
    webhook({ shop_items: [{ direct_link_code: "example", quantity: 2 }] }),
    webhook({ timestamp: new Date((now - 100) * 1000).toISOString() }),
  ]);
  rejected.forEach(({ response }) => assert.equal(response.status, 200));
  assert.equal(ledger.adminView().paymentReview.length, rejected.length);
  assert.equal(await status(), "pending");
  assert.equal(ledger.account(owner).paid, false);

  ledger.createOffer({ code: "SAVE20", kind: "discount", amount: 20,
    checkout: product + "?offer=SAVE20", maxClaims: 1, expiry: null });
  ledger.redeem(owner, "SAVE20");
  assert.equal((await newCheckout()).status, 303);
  assert.match(await (await get("/account/checkout", customer)).text(), /offer=SAVE20/u);
  const transaction = randomUUID();
  now += 3;
  const callbacks = await Promise.all(Array.from({ length: 3 }, () => webhook({
    kofi_transaction_id: transaction, email: "buyer@EXAMPLE.TEST", amount: "8.00",
  })));
  callbacks.forEach(({ response }) => assert.equal(response.status, 200));
  assert.equal(await status(), "paid");
  assert.equal(ledger.adminView(owner).orders.length, 1);
  assert.match(await (await get("/account", customer)).text(), /Paid licence/u);
  assert.throws(activation, { code: "device_limit" });
  const nonce = ledger.challenge(grant.device);
  assert.equal(ledger.renew(grant.device, nonce, proof("renew", grant.device, nonce)).kind, "paid");
  ledger.refund(transaction, owner);
  assert.equal((await webhook({ kofi_transaction_id: transaction })).response.status, 200);
  assert.equal(ledger.account(owner).paid, false);
  const emailKey = payments.emailKey("recovery@example.test");
  const recoveryToken = ledger.createSession("recovery-checkout", emailKey);
  const recoveryOwner = ledger.session(recoveryToken).owner;
  ledger.beginCheckout(recoveryOwner, emailKey, product, priceInCents);
  assert.ok(ledger.checkoutIntent(recoveryOwner, emailKey));
  ledger.holdAfterRestore();
  assert.equal(ledger.checkoutIntent(recoveryOwner, emailKey), undefined);
  assert.throws(() => ledger.beginCheckout(recoveryOwner, emailKey, product, priceInCents), { code: "issuance_paused" });
});
