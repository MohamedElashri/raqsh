import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { LicenceError, uuid } from "./protocol.mjs";

export const priceInCents = 1000;

export function checkoutEmailKey(email, key) {
  if (typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+$/u.test(email)) return undefined;
  const at = email.lastIndexOf("@");
  // Preserve the mailbox name and normalize only the case-insensitive domain.
  const normalized = email.slice(0, at + 1) + email.slice(at + 1).toLowerCase();
  return createHmac("sha256", key).update(`raqsh-kofi-checkout\n${normalized}`).digest("base64url");
}

const secretDigest = (value) => createHash("sha256").update(value).digest();

export function koFiPayments(env, product, key) {
  const file = env.RAQSH_KOFI_WEBHOOK_TOKEN_FILE;
  const code = env.RAQSH_KOFI_PRODUCT_CODE;
  if (!product && !file && !code) return undefined;
  if (!file || !product || !/^[A-Za-z0-9_-]{1,100}$/u.test(code ?? "")) {
    throw new Error("Configure a Ko-fi product URL, product code and webhook token file together.");
  }
  const token = readFileSync(file, "utf8").trim();
  if (token.length < 24 || /\s/u.test(token)) throw new Error("The Ko-fi webhook token is invalid.");
  const expected = secretDigest(token);
  const emailKey = (email) => checkoutEmailKey(email, key);
  return {
    emailKey,
    handle(form, ledger) {
      let order;
      try {
        if (form.getAll("data").length === 1) order = JSON.parse(form.get("data"));
      } catch {}
      if (typeof order?.verification_token !== "string" || !timingSafeEqual(secretDigest(order.verification_token), expected)) {
        throw new LicenceError(403, "forbidden", "The webhook was not authorized.");
      }
      if (order.type !== "Shop Order" || order.is_subscription_payment !== false
        || !Array.isArray(order.shop_items) || !order.shop_items.some((item) => item?.direct_link_code === code)) return;
      const reference = order.kofi_transaction_id;
      if (!uuid(reference)) throw new LicenceError(400, "invalid_order", "The payment reference is invalid.");
      const amount = typeof order.amount === "string" && /^(\d{1,7})(?:\.(\d{1,2}))?$/u.exec(order.amount);
      const cents = amount ? Number(amount[1]) * 100 + Number((amount[2] ?? "").padEnd(2, "0")) : 0;
      const paidAt = typeof order.timestamp === "string" ? Math.floor(Date.parse(order.timestamp) / 1000) : NaN;
      const single = order.shop_items.length === 1 && (order.shop_items[0].quantity ?? 1) === 1;
      const issue = !single ? "Combined or multi-quantity order"
        : order.currency !== "USD" || cents < 1 || !Number.isSafeInteger(paidAt) ? "Payment details need verification" : undefined;
      ledger.fulfilKoFi({ reference, cents, paidAt, emailKey: emailKey(order.email), issue });
    },
  };
}
