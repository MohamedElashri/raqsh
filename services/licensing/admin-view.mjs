import { csrfField, date, escape, page } from "./portal.mjs";
import { opaque } from "./protocol.mjs";

const adminPage = (title, body) => page(title, body, { admin: true });
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const input = (label, name, options = "required") => `<label>${label}<input name="${name}" ${options}></label>`;
const details = (title, body) => `<details><summary>${title}</summary>${body}</details>`;
const reason = input("Reason", "reason", 'maxlength="240" required');
const confirmation = (label) => `<label><input name="confirm" type="checkbox" value="yes" required> ${label}</label>`;

export const signIn = () => adminPage("Licence administration", '<p><a href="/admin/auth/start">Sign in with administrator MFA</a></p>');

export function dashboard(view, session, publicKeys, saved) {
  const { account, orders, offers, audit, paymentReview, retired, query } = view;
  function action(path, title, fields, identifiers = {}, notes = true) {
    return `<form method="post" action="/admin/${path}">${csrfField(session.csrf)}${hidden("request", opaque())}
      ${hidden("q", query ?? "")}${Object.entries(identifiers).map(([key, value]) => hidden(key, value)).join("")}
      <div class="fields">${fields}${notes ? reason : ""}</div><button>${title}</button></form>`;
  }
  const accountId = account?.id;
  const found = query && (offers.some((offer) => offer.code === query.toUpperCase()) || paymentReview.some((order) => order.reference === query));
  const accountControls = !account ? (query && !found ? "<p>No matching account, order or offer.</p>" : "") : `
    <section id="account"><h2>Account</h2><p><code>${escape(accountId)}</code></p>
    ${account.deleted != null ? "<p>Deleted account. Verified orders can be recovered with the original sign-in and receipt, or transferred after support verification.</p>" : `
    <p>${account.paid ? "Paid licence" : "Trial account"}
      ${account.trialEnd ? ` · Trial deadline ${date(account.trialEnd)}` : " · Trial has not started"}</p>
    ${details("Record a verified Ko-fi order", action("purchase", "Record purchase", input("Order reference", "reference", 'maxlength="128" required'), { account: accountId }))}
    ${details("Delete licence account", action("delete-account", "Delete account", confirmation("End renewal and clear sign-in sessions for this account."), { account: accountId }))}`}
    <h3>Orders</h3>${orders.length ? `<ul>${orders.map((order) => `<li><code>${escape(order.reference)}</code>${order.refunded === null
      ? details("Record a refund", action("refund", "Record refund", confirmation("I have confirmed the refund in Ko-fi or with the payment processor."), { account: accountId, reference: order.reference }))
      : ` · Refunded ${date(order.refunded)}`}</li>`).join("")}</ul>` : "<p>No recorded orders.</p>"}
    </section>`;
  const offerFields = input("Code", "code", 'minlength="4" maxlength="40" required')
    + input("Claim limit (blank for unlimited)", "claims", 'type="number" min="1" max="100000"')
    + input("End date in UTC (last day)", "expiry", 'type="date"');
  const discountFields = input("Discount percent", "amount", 'type="number" min="1" max="99" required')
    + input("Ko-fi discount link", "checkout", 'type="url" maxlength="1024" required');
  const offerForm = details("Ko-fi discount", action("create-offer", "Create offer", offerFields + discountFields));
  const offerList = offers.length ? `<ul>${offers.map((offer) => `<li><strong><code>${escape(offer.code)}</code></strong> · ${offer.amount + "% Ko-fi discount"}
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
    <section id="offers"><h2>Offers</h2>${offerForm}${offerList}</section>
    <section id="payments"><h2>Ko-fi payments needing review</h2>${reviewRows}</section>
    <section id="recovery"><h2>Recovery</h2>
    ${retired ? "<p>Sales have ended. Paid buyers can download offline licences.</p>" : "<p>Licence sales and renewal are active.</p>"}
    ${details("Recover a verified purchase", action("recover", "Transfer order", input("Destination account reference", "account", 'maxlength="36" required')
      + input("Order reference", "reference", 'maxlength="128" required') + confirmation("I have independently verified this buyer and order.")))}
    ${details("Download a ledger backup", action("backup", "Download SQLite backup", confirmation("I will store this backup securely.")))}
    <p>Grant signing key <code>${escape(JSON.stringify(publicKeys))}</code></p></section>
    <section id="audit"><h2>Recent administrator actions</h2>${auditRows}</section>`);
}
