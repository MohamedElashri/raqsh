import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { withSnapshot } from "./snapshot.mjs";

const healthFile = "/tmp/raqsh-s3-backup-success";
const uploadTimeout = 120_000;

export function backupConfig(env) {
  const bucket = env.RAQSH_BACKUP_S3_BUCKET;
  const prefix = env.RAQSH_BACKUP_S3_PREFIX || "raqsh/licensing";
  const region = env.RAQSH_BACKUP_S3_REGION || "us-east-1";
  const forcePathStyle = env.RAQSH_BACKUP_S3_PATH_STYLE || "1";
  const conditional = env.RAQSH_BACKUP_S3_CONDITIONAL_WRITE || "1";
  const encryption = env.RAQSH_BACKUP_S3_ENCRYPTION || undefined;
  const credentialsFile = env.RAQSH_BACKUP_S3_CREDENTIALS_FILE;
  const endpoint = URL.parse(env.RAQSH_BACKUP_S3_ENDPOINT ?? "");
  const interval = Number(env.RAQSH_BACKUP_INTERVAL_SECONDS || 3600);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(bucket ?? "") || bucket.includes("..")
    || !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/iu.test(prefix) || prefix.length > 256
    || !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(region) || !["0", "1"].includes(forcePathStyle) || !["0", "1"].includes(conditional)
    || (encryption !== undefined && encryption !== "AES256") || !credentialsFile || !env.RAQSH_LICENCE_DB
    || !Number.isSafeInteger(interval) || interval < 60 || interval > 86_400) {
    throw new Error("Check the S3 endpoint, bucket, credentials file and backup settings.");
  }
  return { bucket, endpoint: endpoint.href, prefix, region, forcePathStyle: forcePathStyle === "1",
    conditional: conditional === "1", encryption, credentialsFile, interval, path: env.RAQSH_LICENCE_DB };
}

async function credentials(path) {
  const data = JSON.parse(await readFile(path, "utf8"));
  const { accessKeyId, secretAccessKey, sessionToken } = data ?? {};
  const valid = (str) => typeof str === "string" && str.length > 0 && !/\s/u.test(str);
  if (!valid(accessKeyId) || !valid(secretAccessKey) || (sessionToken !== undefined && !valid(sessionToken))) {
    throw new Error("The S3 credentials file is invalid.");
  }
  return { accessKeyId, secretAccessKey, sessionToken };
}

export async function uploadSnapshot(config, client, signal) {
  const timestamp = new Date().toISOString();
  const key = `${config.prefix}/${timestamp.slice(0, 10)}/${timestamp}-${randomUUID()}.sqlite`;
  const source = new DatabaseSync(config.path, { readOnly: true, timeout: 5000 });
  try {
    return await withSnapshot(source, async (path) => {
      const sha256 = createHash("sha256");
      const md5 = createHash("md5");
      for await (const chunk of createReadStream(path)) {
        sha256.update(chunk);
        md5.update(chunk);
      }
      const { size } = await stat(path);
      const body = createReadStream(path);
      try {
        const result = await client.send(new PutObjectCommand({
          Bucket: config.bucket, Key: key, IfNoneMatch: config.conditional ? "*" : undefined,
          Body: body, ContentLength: size, ContentType: "application/vnd.sqlite3",
          ContentMD5: md5.digest("base64"), Metadata: { sha256: sha256.digest("hex") },
          ServerSideEncryption: config.encryption,
        }), { abortSignal: AbortSignal.any([signal, AbortSignal.timeout(uploadTimeout)]) });
        if (config.encryption && result.ServerSideEncryption !== config.encryption) {
          throw new Error("S3 did not confirm the requested server-side encryption.");
        }
        return key;
      } finally { body.destroy(); }
    });
  } finally { source.close(); }
}

async function main(env, command) {
  const config = backupConfig(env);
  if (command === "health") {
    const timestamp = Number(await readFile(healthFile, "utf8"));
    const age = Date.now() - timestamp;
    if (!Number.isSafeInteger(timestamp) || age < 0 || age > (2 * config.interval + 120) * 1000) {
      throw new Error("No recent verified S3 backup.");
    }
    return;
  }
  if (command !== "once" && command !== undefined) throw new Error("Invalid S3 backup command.");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const { signal } = controller;
  // Each attempt opens a fresh snapshot stream. The scheduler retries with a new object key.
  const client = new S3Client({
    endpoint: config.endpoint, region: config.region, forcePathStyle: config.forcePathStyle, maxAttempts: 1,
    credentials: await credentials(config.credentialsFile), requestChecksumCalculation: "WHEN_REQUIRED",
    ignoreConfiguredEndpointUrls: true,
  });
  try {
    let retry = 30;
    while (!signal.aborted) {
      let wait = config.interval;
      try {
        await uploadSnapshot(config, client, signal);
        await writeFile(healthFile, String(Date.now()), { mode: 0o600 });
        console.log("Verified licence ledger backup stored in S3.");
        retry = 30;
      } catch {
        if (signal.aborted) break;
        console.error("Licence ledger backup failed. Check the source ledger, temporary space and S3 configuration.");
        if (command === "once") { process.exitCode = 1; break; }
        wait = Math.min(config.interval, retry);
        retry = Math.min(config.interval, retry * 2);
      }
      if (command === "once") break;
      await delay(wait * 1000, undefined, { signal }).catch(() => {});
    }
  } finally { client.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  await main(process.env, process.argv[2]).catch(() => {
    console.error("S3 backup configuration or health check failed.");
    process.exitCode = 1;
  });
}
