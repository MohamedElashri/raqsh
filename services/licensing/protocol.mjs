import { createHash, createPublicKey, randomBytes, sign, verify } from "node:crypto";

export const AUDIENCE = "raqsh.desktop.v2";
export const DAY = 86_400;
export const TRIAL = 28 * DAY;
export const TRIAL_LEASE = 7 * DAY;
export const PAID_LEASE = 30 * DAY;
export const DEVICES = 3;

export class LicenceError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export const opaque = () => randomBytes(32).toString("base64url");
export const digest = (value) => createHash("sha256").update(value).digest("base64url");
export const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
export const uuid = (value) => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

export function decode(value, length) {
  if (typeof value !== "string" || value.length !== Math.ceil(length * 4 / 3)) {
    throw new LicenceError(400, "invalid_request", "Invalid licence request.");
  }
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== length || bytes.toString("base64url") !== value) {
    throw new LicenceError(400, "invalid_request", "Invalid licence request.");
  }
  return bytes;
}

export function verifyProof(key, purpose, origin, id, challenge, signature) {
  const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" });
  const proof = Buffer.from(`Raqsh licence proof v1\n${origin}\n${purpose}\n${id}\n${challenge}`);
  if (!verify(null, proof, publicKey, decode(signature, 64))) {
    throw new LicenceError(403, "invalid_proof", "The installation could not prove possession of its key.");
  }
}

export function signer(origin, privateKey) {
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("The grant signer must be an Ed25519 key.");
  const publicKey = createPublicKey(privateKey).export({ format: "jwk" }).x;
  const kid = digest(decode(publicKey, 32));
  const header = encode({ alg: "Ed25519", typ: "raqsh-grant+jwt", kid });
  return {
    publicKey,
    issue(grant) {
      const body = `${header}.${encode({ v: 2, iss: origin, aud: AUDIENCE, ...grant })}`;
      return `${body}.${sign(null, Buffer.from(body), privateKey).toString("base64url")}`;
    },
  };
}
