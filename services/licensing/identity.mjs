import { createHmac } from "node:crypto";
import * as oidc from "openid-client";

export async function identity({ issuer, id, secret, subjectKey, origin, admin, checkoutEmailKey, loopbackTest = false }) {
  const provider = new URL(issuer);
  if (loopbackTest && (provider.protocol !== "http:" || provider.hostname !== "127.0.0.1")) {
    throw new Error("The test identity provider must use loopback.");
  }
  const execute = loopbackTest ? [oidc.allowInsecureRequests, oidc.enableNonRepudiationChecks] : [oidc.enableNonRepudiationChecks];
  const config = await oidc.discovery(provider, id, secret, oidc.ClientSecretBasic(secret), {
    execute,
  });
  if (!config.serverMetadata().supportsPKCE("S256")) throw new Error("The identity provider must support PKCE S256.");
  config.timeout = 10;
  const redirect_uri = `${origin}${admin ? "/admin/auth/callback" : "/auth/callback"}`;
  return {
    async begin() {
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri, scope: admin ? "openid" : "openid email", state, nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
        ...(admin ? { max_age: "300", acr_values: admin.acr } : {}),
      });
      return { url, verifier, state, nonce };
    },
    async finish(url, { verifier, state, nonce }) {
      const token = await oidc.authorizationCodeGrant(config, url, {
        pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce,
        ...(admin ? { maxAge: 300 } : {}),
      });
      const claims = token.claims();
      if (admin) {
        if (!admin.subjects.has(claims?.sub) || claims.acr !== admin.acr) throw new Error("Administrator assurance failed.");
      } else if (claims?.email_verified !== true || typeof claims.email !== "string" || !claims.email || !claims.sub) {
        throw new Error("A verified email address is required.");
      }
      const subject = createHmac("sha256", subjectKey).update(`${claims.iss}\n${claims.sub}`).digest("base64url");
      return !admin && checkoutEmailKey ? { subject, emailKey: checkoutEmailKey(claims.email) } : subject;
    },
  };
}
