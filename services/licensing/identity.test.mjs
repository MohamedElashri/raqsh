import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { identity } from "./identity.mjs";
import { checkoutEmailKey } from "./kofi.mjs";
import { digest, encode } from "./protocol.mjs";

test("OIDC enforces PKCE, signed claims, customer verification and fresh administrator MFA", async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const id = "raqsh-fixture";
  const secret = "fixture-client-secret";
  const subjectKey = Buffer.alloc(32, 8);
  const relyingParty = "https://licence.example.test";
  const redirect = `${relyingParty}/auth/callback`;
  const adminRedirect = `${relyingParty}/admin/auth/callback`;
  const adminId = "raqsh-admin-fixture";
  const adminSecret = "fixture-admin-client-secret";
  const acr = "urn:fixture:mfa";
  const claimsByCode = new Map();
  let issuer;
  let verifiedPkce = 0;
  const server = createServer(async (request, response) => {
    const send = (status, data) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    if (request.url === "/.well-known/openid-configuration") {
      return send(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"] });
    }
    if (request.url === "/jwks") {
      return send(200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" }] });
    }
    if (request.url !== "/token") return send(404, {});
    let body = "";
    for await (const chunk of request) body += chunk;
    const form = new URLSearchParams(body);
    const claims = claimsByCode.get(form.get("code"));
    const credentials = Buffer.from((request.headers.authorization ?? "").replace(/^Basic /u, ""), "base64")
      .toString().split(":").map(decodeURIComponent);
    const checks = { code: !!claims,
      client: request.headers.authorization?.startsWith("Basic ") && credentials[0] === (claims?.admin ? adminId : id)
        && credentials[1] === (claims?.admin ? adminSecret : secret),
      redirect: form.get("redirect_uri") === (claims?.admin ? adminRedirect : redirect), grant: form.get("grant_type") === "authorization_code",
      pkce: digest(form.get("code_verifier") ?? "") === claims?.challenge };
    const failed = Object.keys(checks).filter((check) => !checks[check]);
    if (failed.length) return send(400, { error: "invalid_grant", error_description: `Fixture rejected ${failed.join(", ")}` });
    verifiedPkce++;
    const now = Math.floor(Date.now() / 1000);
    const profile = claims.admin
      ? { acr: claims.assurance, auth_time: claims.authTime }
      : { email: "fixture@example.test", email_verified: claims.verified };
    const token = `${encode({ alg: "RS256", kid: "fixture" })}.${encode({ iss: issuer, aud: claims.admin ? adminId : id,
      sub: claims.subject, iat: now, exp: now + 60, nonce: claims.nonce, ...profile })}`;
    const signature = claims.forged ? Buffer.alloc(256) : sign("RSA-SHA256", Buffer.from(token), privateKey);
    return send(200, { access_token: "fixture-access-token", token_type: "Bearer", id_token: `${token}.${signature.toString("base64url")}` });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  issuer = `http://127.0.0.1:${server.address().port}`;
  const auth = await identity({ issuer, id, secret, subjectKey, origin: relyingParty, loopbackTest: true });
  const checkoutAuth = await identity({ issuer, id, secret, subjectKey, origin: relyingParty, loopbackTest: true,
    checkoutEmailKey: (email) => checkoutEmailKey(email, subjectKey) });
  const adminAuth = await identity({ issuer, id: adminId, secret: adminSecret, subjectKey, origin: relyingParty,
    loopbackTest: true, admin: { subjects: new Set(["operator-subject"]), acr } });

  async function callback(code, { verified = true, wrongNonce = false, wrongState = false, forged = false, admin = false,
    subject = admin ? "operator-subject" : "provider-subject", assurance = acr, stale = false, missingAuthTime = false, checkout = false } = {}) {
    const client = admin ? adminAuth : checkout ? checkoutAuth : auth;
    const flow = await client.begin();
    assert.equal(flow.url.searchParams.get("scope"), admin ? "openid" : "openid email");
    assert.equal(flow.url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(flow.url.searchParams.get("max_age"), admin ? "300" : null);
    assert.equal(flow.url.searchParams.get("acr_values"), admin ? acr : null);
    const challenge = flow.url.searchParams.get("code_challenge");
    const authTime = missingAuthTime ? undefined : Math.floor(Date.now() / 1000) - (stale ? 600 : 0);
    claimsByCode.set(code, { challenge, nonce: wrongNonce ? "wrong" : flow.nonce, verified, forged, admin, subject, assurance, authTime });
    return client.finish(new URL(`${admin ? adminRedirect : redirect}?code=${code}&state=${wrongState ? "wrong" : flow.state}`), flow);
  }

  const expected = createHmac("sha256", subjectKey).update(`${issuer}\nprovider-subject`).digest("base64url");
  assert.equal(await callback("ok"), expected);
  await assert.rejects(callback("email", { verified: false }), /verified email/u);
  await assert.rejects(callback("nonce", { wrongNonce: true }));
  await assert.rejects(callback("signature", { forged: true }));
  await assert.rejects(callback("state", { wrongState: true }));
  assert.equal(verifiedPkce, 4);
  assert.deepEqual(await callback("checkout", { checkout: true }), {
    subject: expected, emailKey: checkoutEmailKey("fixture@example.test", subjectKey),
  });
  await assert.rejects(callback("unverified-checkout-email", { checkout: true, verified: false }), /verified email/u);
  const operator = createHmac("sha256", subjectKey).update(`${issuer}\noperator-subject`).digest("base64url");
  assert.equal(await callback("admin-ok", { admin: true }), operator);
  await assert.rejects(callback("admin-unknown", { admin: true, subject: "provider-subject" }), /assurance failed/u);
  await assert.rejects(callback("admin-no-mfa", { admin: true, assurance: "urn:fixture:password" }), /assurance failed/u);
  await assert.rejects(callback("admin-stale", { admin: true, stale: true }));
  await assert.rejects(callback("admin-no-auth-time", { admin: true, missingAuthTime: true }));
});
