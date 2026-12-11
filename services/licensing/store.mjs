import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DAY, DEVICES, LicenceError, PAID_LEASE, TRIAL, TRIAL_LEASE, decode, digest, opaque, uuid, verifyProof } from "./protocol.mjs";

const invalid = () => new LicenceError(400, "invalid_request", "Invalid licence request.");
const unavailable = () => new LicenceError(403, "installation_inactive", "This installation is no longer active.");
const gone = () => new LicenceError(410, "challenge_expired", "Start a new licence request.");
const ttl = 10 * 60;
const CHECKOUT_WINDOW = 2 * 3600;
const MAX_DATE = 4_102_444_800;
const extendBy = (until, days) => {
  if (!Number.isSafeInteger(days) || days < 1 || days > 365 || until + days * DAY > MAX_DATE) throw invalid();
  return until + days * DAY;
};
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
      CREATE TABLE IF NOT EXISTS device (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES account(id), key TEXT NOT NULL UNIQUE,
        grant_end INTEGER NOT NULL DEFAULT 0, revoked INTEGER, label TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS device_owner ON device(owner);
      CREATE TABLE IF NOT EXISTS pairing (
        id TEXT PRIMARY KEY, key TEXT NOT NULL, expiry INTEGER NOT NULL,
        owner TEXT REFERENCES account(id), grant TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS challenge (
        id TEXT PRIMARY KEY, installation TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
        expiry INTEGER NOT NULL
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
      INSERT OR IGNORE INTO control VALUES (1, 0);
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
    for (const table of ["pairing", "challenge", "session", "checkout_intent"]) {
      this.db.prepare(`DELETE FROM ${table} WHERE expiry <= ?`).run(now);
    }
    this.db.prepare("DELETE FROM kofi_review WHERE received <= ?").run(now - 30 * DAY);
    this.db.prepare("DELETE FROM device WHERE revoked IS NOT NULL AND grant_end <= ?").run(now);
    this.db.prepare(`DELETE FROM courtesy WHERE owner IN (SELECT id FROM account WHERE deleted IS NOT NULL AND deleted <= ?)`).run(now - 90 * DAY);
    this.db.prepare(`DELETE FROM trial_adjustment WHERE owner IN (SELECT id FROM account WHERE deleted IS NOT NULL AND deleted <= ?)`).run(now - 90 * DAY);
    this.db.prepare(`DELETE FROM redemption WHERE owner IN (SELECT id FROM account WHERE deleted IS NOT NULL AND deleted <= ?)`).run(now - 90 * DAY);
    this.db.prepare("UPDATE account SET subject=NULL, trial_start=NULL WHERE deleted IS NOT NULL AND deleted <= ?").run(now - 90 * DAY);
    this.db.exec(`DELETE FROM account WHERE subject IS NULL AND NOT EXISTS (SELECT 1 FROM purchase WHERE owner=account.id)
      AND NOT EXISTS (SELECT 1 FROM device WHERE owner=account.id) AND NOT EXISTS (SELECT 1 FROM pairing WHERE owner=account.id)`);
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
    const devices = this.db.prepare(`SELECT id, label, grant_end AS grantEnd, revoked FROM device
      WHERE owner=? AND (revoked IS NULL OR grant_end>?) ORDER BY label, id`).all(id, this.clock());
    const adjustment = this.db.prepare("SELECT extra, deadline FROM trial_adjustment WHERE owner=?").get(id);
    const courtesy = this.db.prepare("SELECT expiry FROM courtesy WHERE owner=? AND revoked IS NULL AND (expiry IS NULL OR expiry>?)").get(id, this.clock());
    const trialEnd = account.trialStart === null ? null
      : Math.max(account.trialStart + TRIAL + (adjustment?.extra ?? 0), adjustment?.deadline ?? 0);
    const checkout = this.db.prepare(`SELECT offer.code, offer.amount, offer.checkout, offer.expiry FROM offer
      JOIN redemption ON redemption.code=offer.code WHERE redemption.owner=? AND offer.kind='discount'
        AND offer.disabled IS NULL AND (offer.expiry IS NULL OR offer.expiry>?) ORDER BY redemption.redeemed DESC LIMIT 1`).get(id, this.clock());
    return { ...account, paid, courtesy, devices, trialEnd, checkout };
  }

  deleteAccount(owner) {
    this.transaction((now) => {
      this.db.prepare("UPDATE account SET deleted=? WHERE id=?").run(now, owner);
      this.db.prepare("UPDATE device SET revoked=COALESCE(revoked, ?), label='Retired device' WHERE owner=?").run(now, owner);
      this.db.prepare("DELETE FROM pairing WHERE owner=?").run(owner);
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
      this.db.prepare("INSERT INTO purchase VALUES (?, ?, NULL)").run(reference, owner);
      this.db.prepare("DELETE FROM checkout_intent WHERE owner=?").run(owner);
      this.db.prepare("DELETE FROM kofi_review WHERE reference=?").run(reference);
    });
  }

  beginCheckout(owner, emailKey, product, price) {
    decode(emailKey, 32);
    return this.transaction((now) => {
      const account = this.account(owner);
      if (account.paid) return;
      if (this.db.prepare("SELECT hold FROM control WHERE id=1").get().hold > now) {
        throw new LicenceError(503, "issuance_paused", "Checkout is temporarily paused during licence recovery.");
      }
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
    if (!this.db.prepare("UPDATE purchase SET refunded=COALESCE(refunded, ?) WHERE reference=? AND (? IS NULL OR owner=?)")
      .run(this.clock(), reference, owner ?? null, owner ?? null).changes) {
      throw new LicenceError(404, "purchase_missing", "The order reference was not found.");
    }
  }

  recoverPurchase(owner, reference) {
    if (!uuid(owner) || typeof reference !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(reference)) throw invalid();
    return this.transaction((now) => {
      const target = this.account(owner);
      const order = this.db.prepare(`SELECT purchase.owner, purchase.refunded, account.deleted
        FROM purchase JOIN account ON account.id=purchase.owner WHERE reference=?`).get(reference);
      if (order?.owner === owner && order.refunded === null) return;
      if (!order || order.refunded !== null || order.deleted === null || target.paid) {
        throw new LicenceError(409, "purchase_conflict", "Recovery requires an active order from a deleted account and an unpaid destination account.");
      }
      const { expiry } = this.db.prepare("SELECT MAX(grant_end) AS expiry FROM device WHERE owner=?").get(order.owner);
      if (expiry > now) {
        throw new LicenceError(409, "device_hold", `The old account has grants through ${new Date(expiry * 1000).toISOString()}.`);
      }
      this.db.prepare("UPDATE purchase SET owner=? WHERE reference=?").run(owner, reference);
    });
  }

  hold(until) {
    if (!Number.isSafeInteger(until) || until < this.clock()) throw invalid();
    this.db.prepare("UPDATE control SET hold=MAX(hold, ?) WHERE id=1").run(until);
  }

  holdAfterRestore() {
    this.transaction((now) => {
      this.hold(now + PAID_LEASE);
      this.db.exec("DELETE FROM session; DELETE FROM pairing; DELETE FROM challenge; DELETE FROM checkout_intent;");
    });
  }

  extendTrial(owner, days) {
    return this.transaction((now) => {
      const account = this.account(owner);
      if (account.trialEnd === null) {
        const previous = this.db.prepare("SELECT extra FROM trial_adjustment WHERE owner=?").get(owner);
        const extra = extendBy(previous?.extra ?? 0, days);
        if (now + TRIAL + extra > MAX_DATE) throw invalid();
        this.db.prepare(`INSERT INTO trial_adjustment VALUES (?, ?, NULL) ON CONFLICT(owner)
          DO UPDATE SET extra=excluded.extra`).run(owner, extra);
      } else {
        const deadline = extendBy(Math.max(now, account.trialEnd), days);
        this.db.prepare(`INSERT INTO trial_adjustment VALUES (?, 0, ?) ON CONFLICT(owner)
          DO UPDATE SET deadline=excluded.deadline`).run(owner, deadline);
      }
    });
  }

  grantCourtesy(owner, days) {
    if (days !== null) extendBy(0, days);
    return this.transaction((now) => {
      const account = this.account(owner);
      const current = account.courtesy;
      const expiry = days === null || (current && current.expiry === null) ? null : extendBy(Math.max(now, current?.expiry ?? 0), days);
      this.db.prepare(`INSERT INTO courtesy VALUES (?, ?, NULL) ON CONFLICT(owner)
        DO UPDATE SET expiry=excluded.expiry, revoked=NULL`).run(owner, expiry);
    });
  }

  revokeCourtesy(owner) {
    this.account(owner);
    this.db.prepare("UPDATE courtesy SET revoked=COALESCE(revoked, ?) WHERE owner=?").run(this.clock(), owner);
  }

  createOffer({ code, kind, amount, checkout, maxClaims, expiry }) {
    code = normalizeOffer(code);
    if (!code || !["discount", "courtesy", "trial"].includes(kind)
      || (maxClaims !== null && (!Number.isSafeInteger(maxClaims) || maxClaims < 1 || maxClaims > 100_000))
      || (expiry !== null && (!Number.isSafeInteger(expiry) || expiry <= this.clock() || expiry > MAX_DATE))) throw invalid();
    if (kind === "discount") {
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > 100) throw invalid();
      checkout = koFiLink(checkout);
    } else {
      if (kind === "trial" || amount !== null) extendBy(0, amount);
      checkout = null;
    }
    if (!this.db.prepare("INSERT OR IGNORE INTO offer (code,kind,amount,checkout,max_claims,expiry,created) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(code, kind, amount, checkout, maxClaims, expiry, this.clock()).changes) {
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
      const offer = this.db.prepare("SELECT * FROM offer WHERE code=? AND disabled IS NULL AND (expiry IS NULL OR expiry>?)").get(code, now);
      if (!offer) throw new LicenceError(404, "offer_missing", "This offer is unavailable.");
      if (this.db.prepare("SELECT 1 FROM redemption WHERE code=? AND owner=?").get(code, owner)) return offer.kind;
      if (offer.max_claims !== null && offer.total_claims >= offer.max_claims) throw new LicenceError(409, "offer_limit", "This offer has reached its claim limit.");
      if (offer.kind === "trial") this.extendTrial(owner, offer.amount);
      if (offer.kind === "courtesy") this.grantCourtesy(owner, offer.amount);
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
    const offers = this.db.prepare("SELECT * FROM offer ORDER BY (code IS ?) DESC, created DESC, code LIMIT 100").all(normalizeOffer(key));
    const audit = this.db.prepare("SELECT action,target,reason,actor,timestamp FROM admin_action ORDER BY timestamp DESC, rowid DESC LIMIT 30").all();
    const paymentReview = this.db.prepare("SELECT * FROM kofi_review ORDER BY (reference IS ?) DESC, received DESC LIMIT 30").all(key ?? null);
    const { hold } = this.db.prepare("SELECT hold FROM control WHERE id=1").get();
    return { account, orders, offers, audit, paymentReview, hold, now: this.clock(), query: key };
  }

  createPairing(key) {
    decode(key, 32);
    return this.transaction((now) => {
      this.collect(now);
      if (this.db.prepare("SELECT count(*) AS total FROM pairing").get().total >= 2000) {
        throw new LicenceError(429, "retry_later", "Try again in a few minutes.");
      }
      const id = opaque();
      this.db.prepare("INSERT INTO pairing (id, key, expiry) VALUES (?, ?, ?)").run(id, key, now + ttl);
      return { id, code: digest(id).slice(0, 8), expiresAt: now + ttl };
    });
  }

  pairing(id) {
    decode(id, 32);
    const entry = this.db.prepare("SELECT * FROM pairing WHERE id=? AND expiry>?").get(id, this.clock());
    if (!entry) throw gone();
    return entry;
  }

  approvePairing(id, owner) {
    this.transaction(() => {
      const pairing = this.pairing(id);
      this.account(owner);
      if (pairing.owner && pairing.owner !== owner) throw unavailable();
      this.db.prepare("UPDATE pairing SET owner=? WHERE id=?").run(owner, id);
    });
  }

  finishPairing(id, proof) {
    return this.transaction((now) => {
      this.collect(now);
      const entry = this.pairing(id);
      verifyProof(entry.key, "activate", this.origin, id, id, proof);
      if (!entry.owner) return null;
      let device = this.db.prepare("SELECT * FROM device WHERE key=?").get(entry.key);
      if (device && (device.owner !== entry.owner || device.revoked !== null)) throw unavailable();
      if (entry.grant) {
        const grant = JSON.parse(entry.grant);
        if (device?.id !== grant.device) throw unavailable();
        if (grant.kind === "paid") {
          const account = this.account(entry.owner);
          if (!account.paid && (!account.courtesy || (account.courtesy.expiry !== null && account.courtesy.expiry < grant.exp))) throw unavailable();
        }
        return grant;
      }
      if (!device) {
        const { devices } = this.account(entry.owner);
        if (devices.length >= DEVICES) {
          const pending = devices.filter((item) => item.revoked !== null).map((item) => item.grantEnd);
          throw new LicenceError(409, "device_limit", "All three device slots are occupied. Manage your devices in your account.",
            pending.length ? { availableAt: Math.min(...pending) } : {});
        }
        const used = new Set(devices.map((item) => item.label));
        const label = Array.from({ length: DEVICES }, (_, index) => `Device ${index + 1}`).find((name) => !used.has(name));
        device = this.db.prepare("INSERT INTO device (id, owner, key, label) VALUES (?, ?, ?, ?) RETURNING *")
          .get(randomUUID(), entry.owner, entry.key, label);
      }
      const grant = this.reserveGrant(device, now);
      this.db.prepare("UPDATE pairing SET grant=? WHERE id=?").run(JSON.stringify(grant), id);
      return grant;
    });
  }

  activeDevice(id) {
    if (!uuid(id)) throw invalid();
    const device = this.db.prepare("SELECT * FROM device WHERE id=? AND revoked IS NULL").get(id);
    if (!device) throw unavailable();
    return device;
  }

  challenge(id) {
    return this.transaction((now) => {
      this.activeDevice(id);
      this.collect(now);
      const open = this.db.prepare("SELECT count(*) AS total FROM challenge WHERE installation=?").get(id).total;
      if (open >= 8) throw new LicenceError(429, "retry_later", "Too many pending renewal requests. Try again shortly.");
      const nonce = opaque();
      this.db.prepare("INSERT INTO challenge VALUES (?, ?, ?)").run(nonce, id, now + 90);
      return nonce;
    });
  }

  renew(id, challenge, proof) {
    decode(challenge, 32);
    return this.transaction((now) => {
      const device = this.activeDevice(id);
      verifyProof(device.key, "renew", this.origin, id, challenge, proof);
      if (!this.db.prepare("DELETE FROM challenge WHERE id=? AND installation=? AND expiry>?").run(challenge, id, now).changes) {
        throw gone();
      }
      return this.reserveGrant(device, now);
    });
  }

  reserveGrant(device, now) {
    if (this.db.prepare("SELECT hold FROM control WHERE id=1").get().hold > now) {
      throw new LicenceError(503, "issuance_paused", "Licence issuance is temporarily paused for recovery.");
    }
    const account = this.account(device.owner);
    let trialEnd = account.trialEnd;
    const licensed = account.paid || !!account.courtesy;
    if (!licensed && trialEnd === null) {
      this.db.prepare("UPDATE account SET trial_start=? WHERE id=?").run(now, account.id);
      trialEnd = this.account(device.owner).trialEnd;
    }
    const exp = licensed ? Math.min(now + PAID_LEASE, account.paid ? Infinity : (account.courtesy.expiry ?? Infinity))
      : Math.min(now + TRIAL_LEASE, trialEnd);
    if (exp <= now) throw new LicenceError(403, "trial_expired", "The trial has ended.");
    this.db.prepare("UPDATE device SET grant_end=MAX(grant_end, ?) WHERE id=?").run(exp, device.id);
    return { sub: account.id, device: device.id, cnf: digest(decode(device.key, 32)),
      kind: licensed ? "paid" : "trial", trialEnd: licensed ? null : trialEnd, iat: now, exp };
  }

  nameDevice(owner, id, label) {
    if (!uuid(id) || typeof label !== "string" || !label.trim() || label.length > 60 || /[\x00-\x1f\x7f]/u.test(label)) throw invalid();
    if (!this.db.prepare("UPDATE device SET label=? WHERE id=? AND owner=? AND revoked IS NULL").run(label.trim(), id, owner).changes) throw unavailable();
  }

  revoke(owner, id) {
    if (!uuid(id)) throw invalid();
    return this.transaction((now) => {
      const device = this.db.prepare("UPDATE device SET revoked=COALESCE(revoked, ?) WHERE id=? AND owner=? RETURNING grant_end").get(now, id, owner);
      if (!device) throw unavailable();
      this.db.prepare("DELETE FROM challenge WHERE installation=?").run(id);
      return Math.max(now, device.grant_end);
    });
  }
}
