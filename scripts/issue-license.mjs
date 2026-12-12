import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [secretKey, order, ...extra] = process.argv.slice(2);
if (!secretKey || !order || extra.length || !/^[A-Za-z0-9_.-]{1,128}$/.test(order)) {
  console.error("Usage: node scripts/issue-license.mjs <minisign-secret-key-file> <order-reference>");
  process.exit(1);
}

const scratch = mkdtempSync(join(tmpdir(), "raqsh-licence-"));
try {
  const payload = Buffer.from(JSON.stringify({ product: "raqsh.desktop.individual.v1", order }));
  const message = join(scratch, "licence");
  const signature = join(scratch, "licence.minisig");
  writeFileSync(message, payload, { mode: 0o600 });
  const result = spawnSync("minisign", ["-S", "-s", secretKey, "-m", message, "-x", signature,
    "-t", "Raqsh individual licence v1"], { stdio: ["inherit", 2, 2] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Minisign did not sign the licence.");
  process.stdout.write(`RAQSH1.${payload.toString("base64url")}.${readFileSync(signature).toString("base64url")}\n`);
} finally {
  rmSync(scratch, { force: true, recursive: true });
}
