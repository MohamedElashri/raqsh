import { DEVICES } from "./protocol.mjs";
import brand from "../../branding/brand.json" with { type: "json" };

export const escape = (value) => String(value).replace(/[&<>"']/g, (character) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
export const date = (seconds) => new Date(seconds * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
export const csrfField = (csrf) => `<input type="hidden" name="csrf" value="${escape(csrf)}">`;
const name = escape(brand.displayName);

export function page(title, content, { admin = false } = {}) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escape(title)} · ${name}</title><style>
  :root { color-scheme: light dark; font: 1rem/1.5 system-ui; }
  body { margin: 0; background: Canvas; color: CanvasText; }
  main { max-width: 42rem; margin: 4rem auto; padding: 0 1rem; }
  input,button { font: inherit; color: inherit; margin: .25rem; padding: .25rem .5rem; max-width: 90%; }
  a { color: LinkText; } li { padding-block: .6rem; } code { overflow-wrap: anywhere; }
  .admin { max-width: 70rem; margin-block: 2rem; }
  .admin nav { display: flex; flex-wrap: wrap; gap: .8rem; align-items: center; }
  .admin section { margin-block: 1.5rem; }
  .admin details { border: 1px solid color-mix(in srgb, CanvasText 24%, Canvas); padding: .6rem .85rem; border-radius: .45rem; margin-block: .5rem; }
  .admin summary { cursor: pointer; font-weight: 600; }
  .admin .fields { display: grid; gap: .4rem; grid-template-columns: repeat(auto-fit,minmax(min(14rem,100%),1fr)); }
  .admin label { display: block; }
  .admin :is(label input:not([type=checkbox]), label select) { display: block; box-sizing: border-box; max-width: 100%; width: 100%; margin-inline: 0; }
  .admin table { border-collapse: collapse; width: 100%; overflow-wrap: anywhere; }
  .admin :is(th,td) { padding: .4rem .6rem; border-bottom: 1px solid color-mix(in srgb, CanvasText 24%, Canvas); text-align: start; }
  .table-scroll { overflow-x: auto; }
  </style><main${admin ? ' class="admin"' : ""}><h1>${escape(title)}</h1>${content}${admin ? "" : '<p><a href="/account">Account</a> · <a href="/privacy">Privacy</a></p>'}</main></html>`;
}

export function activate(id, code, session) {
  if (!session) return page(`Activate ${brand.displayName}`, `<p>Sign in to activate this installation. Only approve an activation you started yourself.</p>
    <p><a href="/auth/start?pairing=${escape(id)}">Sign in</a></p>`);
  return page(`Activate ${brand.displayName}`, `<p>Check that <strong><code>${escape(code)}</code></strong> matches the code shown in ${name}.</p>
    <form method="post" action="/activate">${csrfField(session.csrf)}<input type="hidden" name="pairing" value="${escape(id)}">
    <button>Approve installation</button></form>`);
}

export function account(account, session, product, payments) {
  const grant = account.paid ? "Paid licence" : account.courtesy
    ? `Complimentary licence${account.courtesy.expiry ? ` through ${date(account.courtesy.expiry)}` : ""}`
    : account.trialEnd ? `Trial deadline ${date(account.trialEnd)}` : "Trial ready to start";
  const checkout = account.checkout?.checkout ?? product;
  const order = !account.paid && checkout ? `<p>A licence covers three registered devices. A lost device can take up to 30 days to free its slot.</p>
    ${payments ? `<form method="post" action="/account/checkout">${csrfField(session.csrf)}
      <button>${account.checkout ? `Continue to checkout with ${account.checkout.amount}% off` : "Buy an individual licence"}</button></form>`
    : `<p><a href="${escape(checkout)}">${account.checkout ? `Open Ko-fi checkout with your ${account.checkout.amount}% discount` : "Buy an individual licence on Ko-fi"}</a></p>`}` : "";
  const devices = account.devices.map((device) => {
    const hidden = `${csrfField(session.csrf)}<input type="hidden" name="device" value="${escape(device.id)}">`;
    if (device.revoked !== null) {
      return `<li><strong>${escape(device.label)}</strong> · Revoked. Slot available ${date(device.grantEnd)}.</li>`;
    }
    return `<li><strong>${escape(device.label)}</strong> · Grant expires ${date(device.grantEnd)}.
      <form method="post" action="/account/name">${hidden}<label>Device name <input name="label" value="${escape(device.label)}" maxlength="60" required></label>
      <button>Save name</button></form><form method="post" action="/account/revoke">${hidden}<button>Revoke device</button></form></li>`;
  }).join("");
  return page(`${brand.displayName} licence`, `<p>${escape(grant)}</p>
    ${account.paid ? "<p>Return to Raqsh to use your licence. If needed, choose <strong>Renew licence</strong> in the app.</p>" : order}
    <p>Account reference <code>${escape(account.id)}</code>. Share it with ${name} support if you need help with a purchase.</p>
    ${account.notice ? '<p role="status">Offer claimed. Refresh your licence in the app if your access changed.</p>' : ""}
    <form method="post" action="/account/redeem">${csrfField(session.csrf)}<label>Offer code <input name="code" minlength="4" maxlength="40" required></label>
    <button>Claim offer</button></form>
    <h2>Devices (${account.devices.length}/${DEVICES})</h2>
    <p>Revocation stops renewal immediately. The slot becomes available when the last grant expires.</p>
    ${devices ? `<ul>${devices}</ul>` : "<p>No registered devices.</p>"}
    <form method="post" action="/auth/logout">${csrfField(session.csrf)}<button>Sign out</button></form>
    <p><a href="/account/delete">Delete account</a></p>`);
}

export function checkout(pending) {
  return page("Buy a Raqsh licence", `<p>Use the same email address at Ko-fi that you used to sign in to Raqsh. Your licence activates as soon as Ko-fi confirms payment.</p>
    <p><a href="${escape(pending.url)}" target="_blank" rel="noopener noreferrer">Open Ko-fi checkout in a new tab</a></p>
    <p id="payment-status" role="status">Waiting for payment confirmation.</p>
    <p><a href="/account/checkout">Check payment status</a></p>
    <p>If you paid with a different email, use the support address on your Ko-fi receipt and include your Raqsh account reference and Ko-fi order reference.</p>
    <script src="/account/checkout.js" defer></script>`);
}

export const checkoutScript = `
const status = document.getElementById("payment-status");
const deadline = Date.now() + 15 * 60 * 1000;
async function watchPayment() {
  try {
    const response = await fetch("/account/checkout/status", { signal: AbortSignal.timeout(8000) });
    if (response.status === 401) {
      status.textContent = "Sign in again to check your purchase.";
      return;
    }
    if (response.ok) {
      const reply = await response.json();
      if (reply.status === "paid") {
        location.replace("/account");
        return;
      }
      if (reply.status === "closed") {
        status.textContent = "This checkout expired. If you paid, contact the support address on your Ko-fi receipt.";
        return;
      }
    }
  } catch {}
  if (Date.now() < deadline) setTimeout(watchPayment, 3000);
  else status.textContent = "Check payment status to continue.";
}
watchPayment();
`;

export function deleteAccount(session) {
  return page("Delete your licence account", `<p>This signs you out and revokes all licence installations. An installation may keep editing until its offline grant expires. Local boards remain accessible and exportable.</p>
    <p>See Privacy for the limited trial and order records that are retained.</p>
    <form method="post" action="/account/delete">${csrfField(session.csrf)}<button>Delete licence account</button></form>`);
}

export const privacy = () => page("Licence privacy", `<p>${name} licence activation and renewal use an opaque account reference, installation keys and labels, grant dates, and purchase status. The licence service receives no board content, project paths, agent prompts, hardware fingerprints or activity analytics.</p>
  <p>The sign-in provider verifies your email. ${name} retains a keyed identifier for that account. Checkout details are handled by Ko-fi and its payment processors. Share your account reference with support to associate a verified order.</p>
  <p>Automatic checkout matches keyed fingerprints of the sign-in and checkout emails. The licence service stores the fingerprint during the sign-in session and for up to two hours while a checkout is pending. It keeps the Ko-fi transaction reference and the result of processing it. Unmatched notifications retain the reference and a reason for 30 days.</p>
  <p>The service associates offer claims with your account. Support records include the affected reference, the action and its reason, and a keyed identifier for the administrator.</p>
  <p>Private recovery snapshots may retain account records until the backups expire.</p>
  <p>Sign-in flows and renewal challenges expire. When you delete the account, sessions and pending activations are removed. Revoked device records remain until their grants expire. A keyed account identifier and trial dates are kept for up to 90 days to prevent repeat trials. Purchase references remain for order support and financial recordkeeping.</p>`);
