import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

function verifyLedger(db) {
  const check = db.prepare("PRAGMA quick_check").all();
  if (check.length !== 1 || check[0].quick_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get()) {
    throw new Error("The licence ledger failed its integrity check.");
  }
  if (!db.prepare("SELECT hold FROM control WHERE id=1").get()) throw new Error("The licence ledger is incomplete.");
  for (const table of ["account", "purchase"]) db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
}

export function verifySnapshot(path) {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try { verifyLedger(db); }
  finally { db.close(); }
}

export async function withSnapshot(source, use) {
  const directory = await mkdtemp(join(tmpdir(), "raqsh-ledger-backup-"));
  try {
    const path = join(directory, "licences.sqlite");
    await backup(source, path);
    const copy = new DatabaseSync(path);
    try {
      // Preserve accounts and grant expiry while dropping transient authorization data.
      copy.exec(`PRAGMA journal_mode=DELETE;
        PRAGMA secure_delete=ON;
        BEGIN;
        DELETE FROM session;`);
      for (const table of ["desktop_sign_in", "pairing", "challenge", "checkout_intent"]) {
        if (copy.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) {
          copy.exec(`DELETE FROM ${table};`);
        }
      }
      copy.exec("COMMIT; VACUUM;");
      verifyLedger(copy);
    } finally { copy.close(); }
    return await use(path);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
