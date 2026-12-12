import { randomUUID, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DAY, LicenceError, PAID_LEASE, TRIAL, TRIAL_LEASE, decode, digest, opaque, renewalProof, uuid } from "./protocol.mjs";

const invalid = () => new LicenceError(400, "invalid_request", "Invalid licence request.");
const unavailable = () => new LicenceError(403, "account_sign_in_required", "Sign in to your Raqsh account again.");
const gone = () => new LicenceError(410, "sign_in_expired", "Start a new Raqsh sign-in.");
const ttl = 10 * 60;
const CHECKOUT_WINDOW = 2 * 3600;
const MAX_DATE = 4_102_444_800;
const receiptProof = (subject, reference) => digest(`Raqsh receipt recovery v1
${subject}
${reference}`);
const normalizeOffer = (code) => typeof code === "string" && /^[A-Za-z0-9.-]{4,40}$/u.test(code.trim()) ? code.trim().toUpperCase() : null;

export function koFiLink(value) {
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.origin !== "https://ko-fi.com" || url.username || url.password || url.pathname === "/" || url.href.length > 1024) throw invalid();
  return url.href;
}

export class Entitlements {
  constructor(path, origin, clock = () => Math.floor(Date.now() / 1000)) {
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.clock = clock;
    this.origin = origin;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS account (
        id TEXT PRIMARY KEY, subject TEXT UNIQUE, trial_start INTEGER, deleted INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS purchase (
        reference TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES account(id), refunded INTEGER
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_purchase ON purchase(owner) WHERE refunded IS NULL;
      CREATE TABLE IF NOT EXISTS desktop_sign_in (
        id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, expiry INTEGER NOT NULL,
        owner TEXT REFERENCES account(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS session (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES account(id), csrf TEXT NOT NULL, expiry INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS checkout_identity (
        session TEXT PRIMARY KEY REFERENCES session(id) ON DELETE CASCADE, email_key TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS checkout_intent (
        owner TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE, email_key TEXT NOT NULL UNIQUE,
        started INTEGER NOT NULL, expiry INTEGER NOT NULL, minimum INTEGER NOT NULL, url TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS kofi_review (
        reference TEXT PRIMARY KEY, reason TEXT NOT NULL, received INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY CHECK(id=1), hold INTEGER NOT NULL) STRICT;
      INSERT OR IGNORE INTO control (id, hold) VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS trial_adjustment (
        owner TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
        extra INTEGER NOT NULL, deadline INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS courtesy (
        owner TEXT PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE, expiry INTEGER, revoked INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS offer (
        code TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('discount','courtesy','trial')),
        amount INTEGER, checkout TEXT, max_claims INTEGER, expiry INTEGER, disabled INTEGER, created INTEGER NOT NULL,
        total_claims INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS redemption (
        code TEXT REFERENCES offer(code), owner TEXT REFERENCES account(id) ON DELETE CASCADE,
        redeemed INTEGER NOT NULL, PRIMARY KEY (code, owner)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS admin_action (
        id TEXT PRIMARY KEY, actor TEXT NOT NULL, fingerprint TEXT NOT NULL, action TEXT NOT NULL,
        target TEXT NOT NULL, reason TEXT NOT NULL, timestamp INTEGER NOT NULL
      ) STRICT;
    `);
    this.transaction(() => {
      const accountColumns = this.db.prepare("PRAGMA table_info(account)").all().map(({ name }) => name);
      if (!accountColumns.includes("grant_end")) {
        this.db.exec("ALTER TABLE account ADD COLUMN grant_end INTEGER NOT NULL DEFAULT 0");
      }
      if (!accountColumns.includes("renewal_epoch")) {
        this.db.exec("ALTER TABLE account ADD COLUMN renewal_epoch TEXT NOT NULL DEFAULT ''");
      }
      const purchaseColumns = this.db.prepare("PRAGMA table_info(purchase)").all().map(({ name }) => name);
      if (!purchaseColumns.includes("receipt_proof")) {
        this.db.exec("ALTER TABLE purchase ADD COLUMN receipt_proof TEXT");
        const save = this.db.prepare("UPDATE purchase SET receipt_proof=? WHERE reference=?");
        for (const { reference, subject } of this.db.prepare(`SELECT reference, subject FROM purchase
          JOIN account ON account.id=purchase.owner WHERE refunded IS NULL AND subject IS NOT NULL`).iterate()) {
          save.run(receiptProof(subject, reference), reference);
        }
      }
      const controlColumns = this.db.prepare("PRAGMA table_info(control)").all().map(({ name }) => name);
      if (!controlColumns.includes("retired")) {
        this.db.exec("ALTER TABLE control ADD COLUMN retired INTEGER NOT NULL DEFAULT 0");
      }
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='device'").get()) {
        // Keep the latest grant expiry for purchase recovery, then discard the old registration data.
        this.db.exec(`PRAGMA secure_delete=ON;
          UPDATE account SET grant_end=MAX(grant_end, COALESCE(
            (SELECT MAX(grant_end) FROM device WHERE owner=account.id), 0
          ));
          DROP TABLE IF EXISTS challenge;
          DROP TABLE IF EXISTS pairing;
          DROP TABLE device;`);
      }
    });
  }

  transaction(fn) {
    // Browser administration wraps existing operations in the same audit transaction.
    if (this.db.isTransaction) return fn(this.clock());
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn(this.clock());
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  collect(now) {
    for (const table of ["desktop_sign_in", "session", "checkout_intent"]) {
      this.db.prepare(`DELETE FROM ${table} WHERE expiry <= ?`).run(now);
    }
    this.db.prepare("DELETE FROM kofi_review WHERE received <= ?").run(now - 30 * DAY);
    this.db.prepare(`DELETE FROM courtesy WHERE owner IN (SELECT id FROM account WHERE deleted IS NOT NULL AND deleted <= ?)`).run(now - 90 * DAY);
    this.db.prepare(`DELETE FROM trial_adjustment WHERE owner IN (SELECT id FROM account WHERE deleted IS NOT NULL AND deleted <= ?)`).run(now - 90 * DAY);
    this.db.prepare(`DELETE FROM redemption WHERE owner IN (SELECT id FROM account WHERE deleted IS NOT NULL AND deleted <= ?)`).run(now - 90 * DAY);
    this.db.prepare("UPDATE account SET subject=NULL, trial_start=NULL WHERE deleted IS NOT NULL AND deleted <= ?").run(now - 90 * DAY);
    this.db.exec(`DELETE FROM account WHERE subject IS NULL AND NOT EXISTS (SELECT 1 FROM purchase WHERE owner=account.id)
      AND NOT EXISTS (SELECT 1 FROM desktop_sign_in WHERE owner=account.id)`);
  }

  createSession(subject, emailKey) {
    return this.transaction((now) => {
      this.collect(now);
      const id = this.db.prepare(`INSERT INTO account (id, subject) VALUES (?, ?)
        ON CONFLICT(subject) DO UPDATE SET deleted=NULL RETURNING id`).get(randomUUID(), subject).id;
      const token = opaque();
      const session = digest(token);
      this.db.prepare("INSERT INTO session VALUES (?, ?, ?, ?)").run(session, id, opaque(), now + 12 * 3600);
      if (emailKey) this.db.prepare("INSERT INTO checkout_identity VALUES (?, ?)").run(session, emailKey);
      return token;
    });
  }

  session(token) {
    return this.db.prepare(`SELECT owner, csrf, email_key AS emailKey FROM session
      LEFT JOIN checkout_identity ON checkout_identity.session=session.id WHERE id=? AND expiry>?`).get(digest(token), this.clock());
  }

  logout(token) {
    this.db.prepare("DELETE FROM session WHERE id=?").run(digest(token));
  }

  account(id) {
    const account = this.db.prepare("SELECT id, trial_start AS trialStart FROM account WHERE id=? AND deleted IS NULL").get(id);
    if (!account) throw unavailable();
    const paid = !!this.db.prepare("SELECT 1 FROM purchase WHERE owner=? AND refunded IS NULL").get(id);
    const trialEnd = account.trialStart === null ? null : account.trialStart + TRIAL;
    const checkout = this.db.prepare(`SELECT offer.code, offer.amount, offer.checkout, offer.expiry FROM offer
      JOIN redemption ON redemption.code=offer.code WHERE redemption.owner=? AND offer.kind='discount'
        AND offer.disabled IS NULL AND (offer.expiry IS NULL OR offer.expiry>?) ORDER BY redemption.redeemed DESC LIMIT 1`).get(id, this.clock());
    return { ...account, paid, trialEnd, checkout };
  }

  deleteAccount(owner) {
    this.transaction((now) => {
      this.db.prepare("UPDATE account SET deleted=?, renewal_epoch=? WHERE id=? AND deleted IS NULL").run(now, opaque(), owner);
      this.db.prepare("DELETE FROM desktop_sign_in WHERE owner=?").run(owner);
      this.db.prepare("DELETE FROM session WHERE owner=?").run(owner);
      this.db.prepare("DELETE FROM checkout_intent WHERE owner=?").run(owner);
      this.collect(now);
    });
  }

  recordPurchase(owner, reference) {
    if (!uuid(owner) || typeof reference !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(reference)) throw invalid();
    return this.transaction(() => {
      this.account(owner);
      const prior = this.db.prepare("SELECT owner, refunded FROM purchase WHERE reference=?").get(reference);
      if (prior?.owner === owner && prior.refunded === null) return;
      if (prior || this.db.prepare("SELECT 1 FROM purchase WHERE owner=? AND refunded IS NULL").get(owner)) {
        throw new LicenceError(409, "purchase_conflict", "This order or account already has a purchase record.");
      }
      const { subject } = this.db.prepare("SELECT subject FROM account WHERE id=?").get(owner);
      this.db.prepare("INSERT INTO purchase (reference, owner, receipt_proof) VALUES (?, ?, ?)").run(reference, owner, receiptProof(subject, reference));
      this.db.prepare("DELETE FROM checkout_intent WHERE owner=?").run(owner);
      this.db.prepare("DELETE FROM kofi_review WHERE reference=?").run(reference);
    });
  }

  beginCheckout(owner, emailKey, product, price) {
    decode(emailKey, 32);
    return this.transaction((now) => {
      const account = this.account(owner);
      if (account.paid) return;
      if (this.isRetired()) throw new LicenceError(409, "sales_closed", "Raqsh licence sales have ended.");
      this.db.prepare("DELETE FROM checkout_intent WHERE expiry<=?").run(now);
      const collision = this.db.prepare("SELECT owner FROM checkout_intent WHERE email_key=?").get(emailKey);
      if (collision && collision.owner !== owner) {
        throw new LicenceError(409, "checkout_in_progress", "A checkout is already open for this sign-in email.");
      }
      const minimum = Math.max(1, Math.floor(price * (100 - (account.checkout?.amount ?? 0)) / 100));
      const url = account.checkout?.checkout ?? product;
      const prior = this.db.prepare("SELECT * FROM checkout_intent WHERE owner=?").get(owner);
      if (prior?.email_key === emailKey && prior.url === url && prior.minimum === minimum) return;
      this.db.prepare(`INSERT INTO checkout_intent VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE
        SET email_key=excluded.email_key, started=excluded.started, expiry=excluded.expiry, minimum=excluded.minimum,
        url=excluded.url`).run(owner, emailKey, now, now + CHECKOUT_WINDOW, minimum, url);
    });
  }

  checkoutIntent(owner, emailKey) {
    return this.db.prepare(`SELECT url, expiry FROM checkout_intent WHERE owner=? AND email_key=? AND expiry>?`)
      .get(owner, emailKey, this.clock());
  }

  fulfilKoFi({ reference, cents, paidAt, emailKey, issue }) {
    this.transaction((now) => {
      if (this.db.prepare("SELECT 1 FROM purchase WHERE reference=? UNION ALL SELECT 1 FROM kofi_review WHERE reference=?")
        .get(reference, reference)) return;
      const intent = emailKey && this.db.prepare(`SELECT owner, minimum FROM checkout_intent
        WHERE email_key=? AND started<=? AND expiry>? AND expiry>?`).get(emailKey, paidAt || 0, paidAt || 0, now);
      const problem = issue ?? (!intent || paidAt > now + 60 ? "No matching active checkout"
        : cents < intent.minimum ? "Amount below the checkout price" : undefined);
      if (problem) {
        this.db.prepare("INSERT INTO kofi_review VALUES (?, ?, ?)").run(reference, problem, now);
        return;
      }
      this.adminAction({ id: digest(`ko-fi\n${reference}`), actor: "Ko-fi", fingerprint: digest(reference),
        action: "purchase", target: reference, reason: "Ko-fi payment verified automatically" },
      () => this.recordPurchase(intent.owner, reference));
    });
  }

  refund(reference, owner) {
    if (!this.db.prepare("UPDATE purchase SET refunded=COALESCE(refunded, ?), receipt_proof=NULL WHERE reference=? AND (? IS NULL OR owner=?)")
      .run(this.clock(), reference, owner ?? null, owner ?? null).changes) {
      throw new LicenceError(404, "purchase_missing", "The order reference was not found.");
    }
  }

  recoverPurchase(owner, reference, { verifyReceipt = false } = {}) {
    if (!uuid(owner) || typeof reference !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(reference)) throw invalid();
    this.transaction(() => {
      const target = this.account(owner);
      const { subject } = this.db.prepare("SELECT subject FROM account WHERE id=?").get(owner);
      const order = this.db.prepare(`SELECT purchase.owner, purchase.refunded, purchase.receipt_proof, account.deleted
        FROM purchase JOIN account ON account.id=purchase.owner WHERE reference=?`).get(reference);
      if (order?.owner === owner && order.refunded === null) return;
      const expected = receiptProof(subject, reference);
      const verified = !!order?.receipt_proof &&
        timingSafeEqual(decode(order.receipt_proof, 32), decode(expected, 32));
      if (!order || order.refunded !== null || order.deleted === null || target.paid || (verifyReceipt && !verified)) {
        throw new LicenceError(409, "purchase_conflict", verifyReceipt
          ? "This order could not be restored. Contact the support address on your Ko-fi receipt."
          : "Recovery requires a verified order from a deleted account and an unpaid destination account.");
      }
      this.db.prepare("UPDATE purchase SET owner=?, receipt_proof=? WHERE reference=?").run(owner, expected, reference);
      this.db.prepare("DELETE FROM checkout_intent WHERE owner=?").run(owner);
    });
  }

  prepareRestore() {
    this.transaction(() => {
      this.db.exec("DELETE FROM session; DELETE FROM desktop_sign_in; DELETE FROM checkout_intent; UPDATE control SET hold=0 WHERE id=1;");
      this.db.prepare("UPDATE account SET renewal_epoch=?").run(opaque());
    });
  }

  isRetired() {
    return this.db.prepare("SELECT retired FROM control WHERE id=1").get().retired === 1;
  }

  retire() {
    this.db.prepare("UPDATE control SET retired=1 WHERE id=1").run();
  }

  offlineGrant(owner) {
    if (!this.isRetired() || !this.account(owner).paid) throw unavailable();
    return { sub: owner, kind: "offline", trialEnd: null, iat: this.clock(), exp: null };
  }

  createOffer({ code, amount, checkout, maxClaims, expiry }) {
    code = normalizeOffer(code);
    if (!code || !Number.isSafeInteger(amount) || amount < 1 || amount > 99
      || (maxClaims !== null && (!Number.isSafeInteger(maxClaims) || maxClaims < 1 || maxClaims > 100_000))
      || (expiry !== null && (!Number.isSafeInteger(expiry) || expiry <= this.clock() || expiry > MAX_DATE))) throw invalid();
    if (!this.db.prepare("INSERT OR IGNORE INTO offer (code,kind,amount,checkout,max_claims,expiry,created) VALUES (?,'discount',?,?,?,?,?)")
      .run(code, amount, koFiLink(checkout), maxClaims, expiry, this.clock()).changes) {
      throw new LicenceError(409, "offer_exists", "That offer code already exists.");
    }
  }

  disableOffer(code) {
    code = normalizeOffer(code);
    if (!code || !this.db.prepare("UPDATE offer SET disabled=COALESCE(disabled, ?) WHERE code=?").run(this.clock(), code).changes) {
      throw new LicenceError(404, "offer_missing", "The offer was not found.");
    }
  }

  redeem(owner, code) {
    code = normalizeOffer(code);
    if (!code) throw invalid();
    return this.transaction((now) => {
      this.account(owner);
      const offer = this.db.prepare("SELECT * FROM offer WHERE code=? AND kind='discount' AND disabled IS NULL AND (expiry IS NULL OR expiry>?)").get(code, now);
      if (!offer) throw new LicenceError(404, "offer_missing", "This offer is unavailable.");
      if (this.db.prepare("SELECT 1 FROM redemption WHERE code=? AND owner=?").get(code, owner)) return offer.kind;
      if (offer.max_claims !== null && offer.total_claims >= offer.max_claims) throw new LicenceError(409, "offer_limit", "This offer has reached its claim limit.");
      this.db.prepare("INSERT INTO redemption VALUES (?, ?, ?)").run(code, owner, now);
      this.db.prepare("UPDATE offer SET total_claims=total_claims+1 WHERE code=?").run(code);
      return offer.kind;
    });
  }

  adminAction({ id, actor, action, target, reason, fingerprint }, task) {
    decode(id, 32);
    if (typeof reason !== "string" || !reason.trim() || reason.length > 240 || /[\x00-\x1f\x7f]/u.test(reason)
      || typeof target !== "string" || target.length > 128 || /[\x00-\x1f\x7f]/u.test(target)) throw invalid();
    return this.transaction((now) => {
      const prior = this.db.prepare("SELECT actor, fingerprint FROM admin_action WHERE id=?").get(id);
      if (prior) {
        if (prior.actor !== actor || prior.fingerprint !== fingerprint) throw invalid();
        return;
      }
      const value = task(now);
      this.db.prepare("INSERT INTO admin_action VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, actor, fingerprint, action, target, reason.trim(), now);
      return value;
    });
  }

  adminView(query) {
    const key = query?.trim().slice(0, 128);
    const order = key ? this.db.prepare("SELECT reference, owner, refunded FROM purchase WHERE reference=?").get(key) : undefined;
    const id = order?.owner ?? key;
    const entry = uuid(id) ? this.db.prepare("SELECT id, deleted FROM account WHERE id=?").get(id) : undefined;
    const account = entry && (entry.deleted === null ? this.account(entry.id) : entry);
    const orders = entry ? this.db.prepare("SELECT reference, refunded FROM purchase WHERE owner=? ORDER BY reference LIMIT 30").all(entry.id) : [];
    const offers = this.db.prepare("SELECT * FROM offer WHERE kind='discount' ORDER BY (code IS ?) DESC, created DESC, code LIMIT 100").all(normalizeOffer(key));
    const audit = this.db.prepare("SELECT action,target,reason,actor,timestamp FROM admin_action ORDER BY timestamp DESC, rowid DESC LIMIT 30").all();
    const paymentReview = this.db.prepare("SELECT * FROM kofi_review ORDER BY (reference IS ?) DESC, received DESC LIMIT 30").all(key ?? null);
    return { account, orders, offers, audit, paymentReview, retired: this.isRetired(), query: key };
  }

  createSignIn(secretHash) {
    decode(secretHash, 32);
    return this.transaction((now) => {
      this.collect(now);
      if (this.db.prepare("SELECT count(*) AS total FROM desktop_sign_in").get().total >= 2000) {
        throw new LicenceError(429, "retry_later", "Try again in a few minutes.");
      }
      const id = opaque();
      this.db.prepare("INSERT INTO desktop_sign_in (id, secret_hash, expiry) VALUES (?, ?, ?)").run(id, secretHash, now + ttl);
      return { id, code: digest(id).slice(0, 8), expiresAt: now + ttl };
    });
  }

  signIn(id) {
    decode(id, 32);
    const entry = this.db.prepare("SELECT * FROM desktop_sign_in WHERE id=? AND expiry>?").get(id, this.clock());
    if (!entry) throw gone();
    return entry;
  }

  approveSignIn(id, owner) {
    this.transaction(() => {
      const flow = this.signIn(id);
      this.account(owner);
      if (flow.owner && flow.owner !== owner) throw unavailable();
      this.db.prepare("UPDATE desktop_sign_in SET owner=? WHERE id=?").run(owner, id);
    });
  }

  finishSignIn(id, secret, key) {
    return this.transaction((now) => {
      this.collect(now);
      const entry = this.signIn(id);
      decode(secret, 32);
      if (!timingSafeEqual(decode(entry.secret_hash, 32), decode(digest(secret), 32))) throw unavailable();
      if (!entry.owner) return null;
      const grant = this.reserveGrant(entry.owner, now);
      const { epoch } = this.renewalAccount(entry.owner);
      return { grant, renewal: `${entry.owner}.${renewalProof(key, this.origin, entry.owner, epoch).toString("base64url")}` };
    });
  }

  renewalAccount(owner) {
    const row = this.db.prepare("SELECT renewal_epoch AS epoch FROM account WHERE id=? AND deleted IS NULL").get(owner);
    if (!row) throw unavailable();
    return row;
  }

  renew(credential, key) {
    if (typeof credential !== "string" || credential.length !== 80) throw invalid();
    const [owner, proof] = credential.split(".");
    if (!uuid(owner)) throw invalid();
    const supplied = decode(proof, 32);
    return this.transaction((now) => {
      const { epoch } = this.renewalAccount(owner);
      if (!timingSafeEqual(supplied, renewalProof(key, this.origin, owner, epoch))) throw unavailable();
      return this.reserveGrant(owner, now);
    });
  }

  reserveGrant(owner, now) {
    const account = this.account(owner);
    let trialEnd = account.trialEnd;
    if (!account.paid && trialEnd === null) {
      this.db.prepare("UPDATE account SET trial_start=? WHERE id=?").run(now, account.id);
      trialEnd = now + TRIAL;
    }
    if (!account.paid && trialEnd <= now) {
      return { sub: owner, kind: "trial_ended", trialEnd, iat: now, exp: null };
    }
    const exp = account.paid ? now + PAID_LEASE : Math.min(now + TRIAL_LEASE, trialEnd);
    this.db.prepare("UPDATE account SET grant_end=MAX(grant_end, ?) WHERE id=?").run(exp, owner);
    return { sub: owner, kind: account.paid ? "paid" : "trial", trialEnd: account.paid ? null : trialEnd, iat: now, exp };
  }
}
