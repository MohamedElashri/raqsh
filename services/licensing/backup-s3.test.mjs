import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { backupConfig, uploadSnapshot } from "./backup-s3.mjs";
import { PAID_LEASE } from "./protocol.mjs";
import { verifySnapshot } from "./snapshot.mjs";
import { Entitlements } from "./store.mjs";

const origin = "https://licence.example.test";
const time = 1_800_000_000;
const settings = {
  RAQSH_BACKUP_S3_ENDPOINT: "https://objects.example.test:443/storage", RAQSH_BACKUP_S3_BUCKET: "raqsh.fixture",
  RAQSH_BACKUP_S3_CREDENTIALS_FILE: "/secrets/backup",
  RAQSH_BACKUP_S3_PREFIX: "licensed/ledger", RAQSH_LICENCE_DB: "/fixture",
};

test("S3 backup rejects missing and malformed deployment settings", () => {
  assert.equal(backupConfig(settings).interval, 3600);
  assert.equal(backupConfig(settings).region, "us-east-1");
  assert.equal(backupConfig(settings).endpoint, "https://objects.example.test/storage");
  assert.equal(backupConfig(settings).forcePathStyle, true);
  assert.equal(backupConfig({ ...settings, RAQSH_BACKUP_S3_REGION: "auto", RAQSH_BACKUP_S3_PATH_STYLE: "0" }).forcePathStyle, false);
  for (const update of [{ RAQSH_BACKUP_S3_ENDPOINT: "" }, { RAQSH_BACKUP_S3_ENDPOINT: "http://objects.example.test" },
    { RAQSH_BACKUP_S3_ENDPOINT: "https://operator:password@objects.example.test" }, { RAQSH_BACKUP_S3_CREDENTIALS_FILE: "" },
    { RAQSH_BACKUP_S3_REGION: "not a region" }, { RAQSH_BACKUP_S3_PATH_STYLE: "auto" },
    { RAQSH_BACKUP_S3_ENCRYPTION: "unknown" }, { RAQSH_BACKUP_S3_CONDITIONAL_WRITE: "yes" }, { RAQSH_BACKUP_S3_BUCKET: "http://example.test" },
    { RAQSH_BACKUP_S3_PREFIX: "invalid/../prefix" }, { RAQSH_BACKUP_INTERVAL_SECONDS: "0" }, { RAQSH_LICENCE_DB: "" }]) {
    assert.throws(() => backupConfig({ ...settings, ...update }), /S3 endpoint/u);
  }
});

test("S3 transport uploads a verified WAL snapshot and it can be restored with a device hold", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "raqsh-s3-test-"));
  const config = backupConfig({ ...settings, RAQSH_LICENCE_DB: join(root, "ledger.sqlite") });
  let now = time;
  const ledger = new Entitlements(config.path, origin, () => now);
  const originalSession = ledger.createSession("test-account");
  const owner = ledger.session(originalSession).owner;
  ledger.recordPurchase(owner, "backup-order");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "jwk" }).x;
  const pairing = ledger.createPairing(key);
  ledger.approvePairing(pairing.id, owner);
  const proof = sign(null, Buffer.from(`Raqsh licence proof v1\n${origin}\nactivate\n${pairing.id}\n${pairing.id}`), privateKey).toString("base64url");
  const grant = ledger.finishPairing(pairing.id, proof);
  const nonce = ledger.challenge(grant.device);

  let answer = "ok";
  const received = [];
  const endpoint = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const headers = request.headers;
    received.push({ body, headers, url: request.url, method: request.method });
    if (answer === "unavailable") return response.writeHead(503, { "Content-Type": "application/xml" })
      .end("<Error><Code>ServiceUnavailable</Code></Error>");
    if (answer === "invalid-digest" || headers["content-md5"] !== createHash("md5").update(body).digest("base64")) {
      return response.writeHead(400, { "Content-Type": "application/xml" }).end("<Error><Code>BadDigest</Code></Error>");
    }
    if (answer === "confirm-encryption") response.setHeader("x-amz-server-side-encryption", "AES256");
    response.writeHead(200).end();
  });
  await new Promise((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
  const client = new S3Client({ region: config.region, endpoint: `http://127.0.0.1:${endpoint.address().port}`, forcePathStyle: true,
    maxAttempts: 1, requestChecksumCalculation: "WHEN_REQUIRED",
    credentials: { accessKeyId: "test-only-key", secretAccessKey: "test-only-secret" } });
  t.after(async () => {
    client.destroy();
    await new Promise((resolve) => endpoint.close(resolve));
    ledger.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const upload = (overrides) => uploadSnapshot({ ...config, ...overrides }, client, new AbortController().signal);
  const objectKey = await upload();
  const [{ body, headers, url, method }] = received;
  assert.equal(method, "PUT");
  assert.equal(decodeURIComponent(url).split("?")[0], `/${config.bucket}/${objectKey}`);
  assert.match(objectKey, /^licensed\/ledger\/\d{4}-\d{2}-\d{2}\/.+\.sqlite$/u);
  assert.match(headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-only-key\//u);
  assert.equal(headers["x-amz-expected-bucket-owner"], undefined);
  assert.equal(headers["x-amz-server-side-encryption"], undefined);
  assert.equal(headers["x-amz-sdk-checksum-algorithm"], undefined);
  assert.equal(headers["if-none-match"], "*");
  assert.equal(headers["content-md5"], createHash("md5").update(body).digest("base64"));
  assert.equal(headers["x-amz-meta-sha256"], createHash("sha256").update(body).digest("hex"));
  assert.equal(headers["content-length"], String(body.length));
  assert.ok(!body.includes(ledger.session(originalSession).csrf));
  assert.ok(!body.includes(nonce));
  assert.ok(ledger.pairing(pairing.id));
  const restoredPath = join(root, "restore.sqlite");
  writeFileSync(restoredPath, body);
  verifySnapshot(restoredPath);
  const restored = new Entitlements(restoredPath, origin, () => now);
  try {
    for (const table of ["session", "pairing", "challenge"]) {
      assert.equal(restored.db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total, 0);
    }
    assert.equal(restored.account(owner).paid, true);
    assert.equal(restored.account(owner).devices[0].grantEnd, grant.exp);
    restored.holdAfterRestore();
    const renew = () => {
      const challenge = restored.challenge(grant.device);
      const message = Buffer.from(`Raqsh licence proof v1\n${origin}\nrenew\n${grant.device}\n${challenge}`);
      return restored.renew(grant.device, challenge, sign(null, message, privateKey).toString("base64url"));
    };
    assert.throws(renew, { code: "issuance_paused" });
    now += PAID_LEASE;
    assert.equal(renew().sub, owner);
  } finally { restored.db.close(); }
  writeFileSync(join(root, "broken.sqlite"), Buffer.from("not a ledger"));
  assert.throws(() => verifySnapshot(join(root, "broken.sqlite")));
  for (const failure of ["unavailable", "invalid-digest"]) {
    answer = failure;
    await assert.rejects(upload());
  }
  answer = "ok";
  await assert.rejects(upload({ encryption: "AES256" }), /encryption/u);
  answer = "confirm-encryption";
  await upload({ encryption: "AES256", conditional: false });
  assert.equal(received.at(-1).headers["if-none-match"], undefined);
  assert.equal(received.at(-1).headers["x-amz-server-side-encryption"], "AES256");
  assert.equal(new Set(received.map((request) => request.url)).size, received.length);
  assert.equal(received.length, 5);
});
