import { csrfField, date, escape, page } from "./portal.mjs";
import { opaque } from "./protocol.mjs";

const adminPage = (title, body) => page(title, body, { admin: true });
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const input = (label, name, options = "required") => `<label>${label}<input name="${name}" ${options}></label>`;
const days = (label, options = "required") => input(label, "days", `type="number" min="1" max="365" ${options}`);
const details = (title, body) => `<details><summary>${title}</summary>${body}</details>`;
const reason = input("Reason", "reason", 'maxlength="240" required');
const confirmation = (label) => `<label><input name="confirm" type="checkbox" value="yes" required> ${label}</label>`;

export const signIn = () => adminPage("Licence administration", '<p><a href="/admin/auth/start">Sign in with administrator MFA</a></p>');

export function dashboard(view, session, publicKeys, saved) {
  const { account, orders, offers, audit, paymentReview, hold, now, query } = view;
  function action(path, title, fields, identifiers = {}, notes = true) {
    return `<form method="post" action="/admin/${path}">${csrfField(session.csrf)}${hidden("request", opaque())}
      ${hidden("q", query ?? "")}${Object.entries(identifiers).map(([key, value]) => hidden(key, value)).join("")}
      <div class="fields">${fields}${notes ? reason : ""}</div><button>${title}</button></form>`;
  }
  const accountId = account?.id;
  const found = query && (offers.some((offer) => offer.code === query.toUpperCase()) || paymentReview.some((order) => order.reference === query));
  const accountControls = !account ? (query && !found ? "<p>No matching account, order or offer.</p>" : "") : `
    <section id="account"><h2>Account</h2><p><code>${escape(accountId)}</code></p>
    ${account.deleted != null ? "<p>Deleted account. Verified orders can be recovered after their last offline grant expires.</p>" : `
    <p>${account.paid ? "Paid licence" : account.courtesy ? `Complimentary${account.courtesy.expiry ? ` through ${date(account.courtesy.expiry)}` : " licence"}` : "Trial account"}
      ${account.trialEnd ? ` · Trial deadline ${date(account.trialEnd)}` : " · Trial has not started"}</p>
    ${details("Record a verified Ko-fi order", action("purchase", "Record purchase", input("Order reference", "reference", 'maxlength="128" required'), { account: accountId }))}
    ${details("Extend the trial", action("extend", "Extend trial", days("Additional days"), { account: accountId }))}
    ${details("Grant complimentary access", action("courtesy", "Grant access", days("Days (blank for permanent access)", ""), { account: accountId }))}
    ${account.courtesy ? details("End complimentary access", action("revoke-courtesy", "End complimentary access", confirmation("Stop issuing complimentary grants. Existing grants can run to expiry."), { account: accountId })) : ""}
    <h3>Devices (${account.devices.length}/3)</h3>
    ${account.devices.length ? `<ul>${account.devices.map((device) => `<li><strong>${escape(device.label)}</strong> · ${device.revoked === null ? "Grant expires" : device.grantEnd > now ? "Revoked, slot reserved until" : "Revoked, slot released"} ${date(device.grantEnd)}
      ${device.revoked === null ? details("Revoke device", action("revoke-device", "Revoke device", confirmation("Keep its slot reserved until the last grant expires."), { account: accountId, device: device.id })) : ""}</li>`).join("")}</ul>` : "<p>No registered devices.</p>"}
    ${details("Delete licence account", action("delete-account", "Delete account", confirmation("End access to this account and revoke all of its devices."), { account: accountId }))}`}
    <h3>Orders</h3>${orders.length ? `<ul>${orders.map((order) => `<li><code>${escape(order.reference)}</code>${order.refunded === null
      ? details("Record a refund", action("refund", "Record refund", confirmation("I have confirmed the refund in Ko-fi or with the payment processor."), { account: accountId, reference: order.reference }))
      : ` · Refunded ${date(order.refunded)}`}</li>`).join("")}</ul>` : "<p>No recorded orders.</p>"}
    </section>`;
  const offerFields = input("Code", "code", 'minlength="4" maxlength="40" required')
    + input("Claim limit (blank for unlimited)", "claims", 'type="number" min="1" max="100000"')
    + input("End date in UTC (last day)", "expiry", 'type="date"');
  const offerForms = [
    ["Ko-fi discount", "discount", input("Discount percent", "amount", 'type="number" min="1" max="100" required')
      + input("Ko-fi discount link", "checkout", 'type="url" maxlength="1024" required')],
    ["Complimentary licence code", "courtesy", input("Days (blank for permanent access)", "amount", 'type="number" min="1" max="365"')],
    ["Trial extension code", "trial", input("Additional days", "amount", 'type="number" min="1" max="365" required')],
  ].map(([title, kind, fields]) => details(title, action("create-offer", "Create offer", offerFields + fields, { kind }))).join("");
  const offerList = offers.length ? `<ul>${offers.map((offer) => `<li><strong><code>${escape(offer.code)}</code></strong> · ${offer.kind === "discount" ? `${offer.amount}% Ko-fi discount` : offer.kind === "trial" ? `${offer.amount}-day trial extension` : `Complimentary${offer.amount ? ` for ${offer.amount} days` : " permanently"}`}
    · ${offer.total_claims}${offer.max_claims === null ? "" : `/${offer.max_claims}`} claims
    ${offer.expiry ? ` · Ends ${date(offer.expiry)}` : ""} ${offer.disabled !== null ? " · Disabled" : details("Disable offer", action("disable-offer", "Disable offer", "", { code: offer.code }))}</li>`).join("")}</ul>` : "<p>No offers yet.</p>";
  const auditRows = audit.length ? `<div class="table-scroll"><table><thead><tr><th>Time</th><th>Action</th><th>Target</th><th>Actor</th><th>Reason</th></tr></thead>
    <tbody>${audit.map((item) => `<tr><td>${date(item.timestamp)}</td><td>${escape(item.action)}</td><td><code>${escape(item.target)}</code></td>
    <td><code>${escape(item.actor.slice(0, 12))}</code></td><td>${escape(item.reason)}</td></tr>`).join("")}</tbody></table></div>` : "<p>No recorded actions.</p>";
  const reviewRows = paymentReview.length ? `<ul>${paymentReview.map((order) => `<li><code>${escape(order.reference)}</code> ·
    ${escape(order.reason)} · ${date(order.received)}</li>`).join("")}</ul>` : "<p>No Ko-fi payments need review.</p>";

  return adminPage("Licence administration", `<nav aria-label="Administration"><a href="/admin">Account lookup</a> <a href="#offers">Offers</a>
    <a href="#payments">Payments</a> <a href="#recovery">Recovery</a> <a href="#audit">Audit</a>
    <form method="post" action="/admin/logout">${csrfField(session.csrf)}<button>Sign out</button></form></nav>
    ${saved ? '<p role="status">Change saved.</p>' : ""}
    <section><h2>Look up a record</h2><form method="get" action="/admin">
    ${input("Account reference, order reference or offer code", "q", `maxlength="128" value="${escape(query ?? "")}" required`)}<button>Find</button></form></section>
    ${accountControls}
    <section id="offers"><h2>Offers</h2>${offerForms}${offerList}</section>
    <section id="payments"><h2>Ko-fi payments needing review</h2>${reviewRows}</section>
    <section id="recovery"><h2>Recovery</h2>
    ${hold > now ? `<p>Grant issuance is paused until ${date(hold)}.</p>` : "<p>Grant issuance is active.</p>"}
    ${details("Recover a verified purchase", action("recover", "Transfer order", input("Destination account reference", "account", 'maxlength="36" required')
      + input("Order reference", "reference", 'maxlength="128" required') + confirmation("I have independently verified this buyer and order.")))}
    ${details("Download a ledger backup", action("backup", "Download SQLite backup", confirmation("I will store this backup securely.")))}
    ${details("Pause issuance after a stale restore", action("hold", "Pause issuance", confirmation("Pause new grants and renewals for up to 30 days.")))}
    <p>Grant signing key <code>${escape(JSON.stringify(publicKeys))}</code></p></section>
    <section id="audit"><h2>Recent administrator actions</h2>${auditRows}</section>`);
}
