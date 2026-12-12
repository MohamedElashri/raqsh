import { createPrivateKey } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { opaque, signer } from "../../services/licensing/protocol.mjs";
import { service } from "../../services/licensing/server.mjs";
import { Entitlements } from "../../services/licensing/store.mjs";

const [directory, port] = process.argv.slice(2);
if (!directory || !/^\d+$/u.test(port)) throw new Error("Pass a disposable fixture directory and port.");
const origin = `http://127.0.0.1:${port}`;
const ledger = new Entitlements(join(directory, "accounts.sqlite"), origin);
const real = signer(origin, createPrivateKey(readFileSync(join(directory, "signer.pem"))));
const shorter = join(directory, "lease-seconds");
const issuer = {
  issue(grant) {
    if (grant.exp === null || !existsSync(shorter)) return real.issue(grant);
    const seconds = Number(readFileSync(shorter, "utf8"));
    return real.issue({ ...grant, exp: Math.min(grant.exp, grant.iat + seconds) });
  },
};
const auth = {
  async begin() {
    const state = opaque();
    return { state, url: `${origin}/auth/callback?state=${state}` };
  },
  async finish(url, expected) {
    if (url.searchParams.get("state") !== expected.state) throw new Error("Invalid fixture state.");
    return "disposable-test-identity";
  },
};
const server = service({ origin, ledger, issuer, renewalKey: Buffer.alloc(32, 7), auth });
server.prependListener("request", (request) => {
  const path = new URL(request.url, origin).pathname;
  if (!path.startsWith("/v1/")) return;
  let json = "";
  request.on("data", (chunk) => { json += chunk.toString("utf8"); });
  request.on("end", () => {
    const fields = Object.keys(JSON.parse(json)).sort();
    appendFileSync(join(directory, "licence-traffic.jsonl"), `${JSON.stringify({ path, fields })}\n`);
  });
});
server.listen(Number(port), "127.0.0.1", () => console.log("Ready"));
