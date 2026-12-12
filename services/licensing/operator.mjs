import { createPrivateKey } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { readOrigin } from "./server.mjs";
import { signer } from "./protocol.mjs";
import { verifySnapshot, withSnapshot } from "./snapshot.mjs";
import { Entitlements } from "./store.mjs";

process.umask(0o077);
const [command, ...args] = process.argv.slice(2);
const env = process.env;
try {
  if (command === "verify-backup" && args.length === 1) {
    verifySnapshot(args[0]);
    console.log("Licence ledger integrity verified.");
  } else if (command === "public-key" && args.length === 0) {
    const origin = readOrigin(env.RAQSH_LICENCE_ORIGIN);
    console.log(JSON.stringify([signer(origin, createPrivateKey(readFileSync(env.RAQSH_LICENCE_SIGNER_FILE))).publicKey]));
  } else {
    const ledger = new Entitlements(env.RAQSH_LICENCE_DB, readOrigin(env.RAQSH_LICENCE_ORIGIN));
    try {
      if (command === "purchase" && args.length === 2) ledger.recordPurchase(...args);
      else if (command === "recover-purchase" && args.length === 2) ledger.recoverPurchase(...args);
      else if (command === "refund" && args.length === 1) ledger.refund(args[0]);
      else if (command === "prepare-restored-ledger" && args.length === 0) ledger.prepareRestore();
      else if (command === "retire-licence-service" && args.length === 0) ledger.retire();
      else if (command === "backup" && args.length === 1) await withSnapshot(ledger.db, (path) => copyFile(path, args[0], constants.COPYFILE_EXCL));
      else throw new Error("Use public-key, purchase <account> <order>, recover-purchase <account> <order>, refund <order>, backup <path>, verify-backup <path>, prepare-restored-ledger or retire-licence-service.");
    } finally { ledger.db.close(); }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
