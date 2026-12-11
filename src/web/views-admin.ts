// HTML for the status, WhatsApp linking and group settings pages.
// These pages are for Mo only: REVIEW.md tells Claude in Chrome never to open
// /whatsapp or /settings. Every value is escaped by Hono's `html` template.
import { html, raw } from "hono/html";
import type { GroupInfo, LinkState, LinkStatus } from "../bot/whatsapp.ts";
import { formatPairingCode } from "../bot/whatsapp.ts";
import { FIELD_TYPE_LABELS, FIELD_TYPES, MAX_FIELDS, type FormField } from "../core/form.ts";
import { formatLocal } from "../core/time.ts";
import { TIMING_LIMITS, type Timing } from "../core/timing.ts";
import { layout, message, type PageContext } from "./views.ts";

type Html = ReturnType<typeof html>;

export const LINK_STATE_LABELS: Record<LinkState, string> = {
  connecting: "Connecting",
  waiting_for_link: "Waiting for link (not linked yet)",
  connected: "Connected",
  logged_out: "Logged out",
  stopped: "Stopped",
};

export interface GroupCheck {
  jid: string | undefined;
  name: string;
  source: "dashboard" | "env" | "none";
  /** The group as WhatsApp reports it, if we could look it up. */
  info?: GroupInfo | undefined;
  /** Why we couldn't look it up. */
  lookupError?: string | undefined;
}

/** Plain-words problems with the guarded group. Empty when all is well. */
export function groupWarnings(g: GroupCheck): string[] {
  if (!g.jid) return ["No group is chosen yet, so join requests are ignored. Choose one in Settings."];
  if (g.lookupError) return [g.lookupError];
  if (!g.info) return ["The bot is not in this group (or the group no longer exists). Choose another group in Settings."];
  const out: string[] = [];
  if (!g.info.botIsAdmin) out.push("The bot is not an admin of this group, so it cannot approve or reject requests. Make it an admin in WhatsApp.");
  if (!g.info.approvalRequired) out.push("\"Approve new participants\" is off, so people join without being screened. Turn it on in the group settings.");
  return out;
}

function yesNo(v: boolean): string {
  return v ? "yes" : "no";
}

// ── /status ──────────────────────────────────────────────────────────────────

export interface StatusData {
  link: LinkStatus;
  linkedNumber: string | undefined;
  group: GroupCheck;
  outbox: { waiting: number; failed: number; sentToday: number; maxPerDay: number };
  daily: { todaysFajr: string; lastRun: string | undefined; nextRun: string | "due" };
}

export function statusPage(ctx: PageContext, d: StatusData): Html {
  const warnings = groupWarnings(d.group);
  return layout(
    "Status",
    ctx,
    html`<h1>Status</h1>
<h2>WhatsApp</h2>
<dl class="fields">
  <dt>State</dt><dd>${LINK_STATE_LABELS[d.link.state]} since ${formatLocal(d.link.since, ctx.tz)}</dd>
  ${d.link.reason ? html`<dt>Reason</dt><dd>${d.link.reason}</dd>` : ""}
  <dt>Linked number</dt><dd>${d.linkedNumber ?? "not linked"}</dd>
</dl>
${d.link.state !== "connected" ? html`<p class="warning" role="alert">WhatsApp is not connected. Nothing is sent and no requests are handled until it is.</p>` : ""}
${ctx.role === "user" ? html`<p><a href="/whatsapp">Manage the WhatsApp link</a></p>` : ""}

<h2>Guarded group</h2>
<dl class="fields">
  <dt>Name used in messages</dt><dd>${d.group.name}</dd>
  <dt>WhatsApp group</dt><dd>${d.group.info ? d.group.info.name : d.group.jid ?? "none chosen"}</dd>
  ${
    d.group.info
      ? html`<dt>Members</dt><dd>${d.group.info.size}</dd>
  <dt>Bot is admin</dt><dd>${yesNo(d.group.info.botIsAdmin)}</dd>
  <dt>Approve new participants</dt><dd>${d.group.info.approvalRequired ? "on" : "off"}</dd>`
      : ""
  }
  <dt>Chosen in</dt><dd>${d.group.source === "dashboard" ? "the dashboard" : d.group.source === "env" ? ".env (first-run default)" : "nowhere yet"}</dd>
</dl>
${warnings.map((w) => html`<p class="warning" role="alert">${w}</p>`)}
${ctx.role === "user" ? html`<p><a href="/settings">Change the guarded group</a></p>` : ""}

<h2>Outbox</h2>
<dl class="fields">
  <dt>Messages waiting</dt><dd>${d.outbox.waiting}</dd>
  <dt>Sent today</dt><dd>${d.outbox.sentToday} of ${d.outbox.maxPerDay}</dd>
  <dt>Failed (gave up)</dt><dd>${d.outbox.failed}</dd>
</dl>

<h2>Daily job</h2>
<dl class="fields">
  <dt>Today's Fajr</dt><dd>${d.daily.todaysFajr}</dd>
  <dt>Last run</dt><dd>${d.daily.lastRun ?? "never"}</dd>
  <dt>Next run</dt><dd>${d.daily.nextRun === "due" ? "now (as soon as WhatsApp is connected)" : d.daily.nextRun}</dd>
</dl>`,
  );
}

// ── /whatsapp ────────────────────────────────────────────────────────────────

export function whatsappPage(
  ctx: PageContext,
  d: { link: LinkStatus; linkedNumber: string | undefined; qrSvg?: string | undefined; notice?: string | undefined; error?: string | undefined },
): Html {
  const { link } = d;
  const waiting = link.state === "connecting" || link.state === "waiting_for_link";
  let body: Html;
  if (link.state === "connected") {
    body = html`<p>Linked as <strong>${d.linkedNumber ?? "unknown number"}</strong> since ${formatLocal(link.since, ctx.tz)}.</p>
<form method="get" action="/whatsapp/confirm">
  <input type="hidden" name="action" value="unlink">
  <button type="submit">Unlink this WhatsApp</button>
</form>`;
  } else if (link.state === "waiting_for_link") {
    body = html`<p>Not linked yet. On the bot's phone: <strong>WhatsApp &gt; Settings &gt; Linked devices &gt; Link a device</strong>, then scan this code.</p>
<div class="qr">${d.qrSvg ? raw(d.qrSvg) : html`<p>Waiting for a QR code...</p>`}</div>
<p><small>The code changes every few seconds. This page reloads itself.</small></p>
<p><a href="/whatsapp/pair">Link with a phone number instead</a> (useful when this page is open on the phone that has to scan).</p>`;
  } else if (link.state === "connecting") {
    body = html`<p>Connecting to WhatsApp... This page reloads itself.</p>`;
  } else if (link.state === "logged_out") {
    body = html`<p class="error" role="alert">${link.reason ?? "WhatsApp logged this device out."}</p>
<form method="get" action="/whatsapp/confirm">
  <input type="hidden" name="action" value="unlink">
  <button type="submit">Link again (delete the old login and show a new QR code)</button>
</form>`;
  } else {
    body = html`<p class="error" role="alert">${link.reason ?? "The connection stopped."}</p>
<form method="get" action="/whatsapp/confirm">
  <input type="hidden" name="action" value="reconnect">
  <button type="submit">Reconnect with the saved login</button>
</form>
<form method="get" action="/whatsapp/confirm">
  <input type="hidden" name="action" value="unlink">
  <button type="submit">Unlink and start over with a new QR code</button>
</form>`;
  }
  return layout(
    "WhatsApp link",
    ctx,
    html`<h1>WhatsApp link: ${LINK_STATE_LABELS[link.state]}</h1>
${message(d.notice, d.error)}
${body}`,
    waiting ? { refreshSeconds: 5 } : {},
  );
}

export function pairFormPage(ctx: PageContext, error?: string): Html {
  return layout(
    "Link with a phone number",
    ctx,
    html`<h1>Link with a phone number</h1>
${message(undefined, error)}
<p class="warning">This may not work with the Baileys version Bawwab uses (7.0.2): WhatsApp can reject the code without saying so. If the code doesn't work, use the QR code.</p>
<form method="post" action="/whatsapp/pair">
  <label for="phone">The bot's phone number, with country code</label>
  <input id="phone" name="phone" required maxlength="20" inputmode="tel" placeholder="97412345678">
  <p><button type="submit">Get a pairing code</button></p>
</form>
<p><a href="/whatsapp">Back to the QR code</a></p>`,
  );
}

export function pairCodePage(ctx: PageContext, link: LinkStatus): Html {
  if (link.state === "connected") {
    return layout("Linked", ctx, html`<h1>Linked</h1><p class="notice" role="status">WhatsApp is linked.</p><p><a href="/status">Go to the status page</a></p>`);
  }
  return layout(
    "Pairing code",
    ctx,
    html`<h1>Pairing code</h1>
${
  link.pairingCode
    ? html`<p class="code">${formatPairingCode(link.pairingCode)}</p>
<p>On the bot's phone: <strong>WhatsApp &gt; Settings &gt; Linked devices &gt; Link a device &gt; Link with phone number instead</strong>, and type this code.</p>
<p class="warning">This may not work with Baileys 7.0.2. If nothing happens within a minute, <a href="/whatsapp/pair">ask for a new code</a> or <a href="/whatsapp">use the QR code</a>.</p>`
    : html`<p class="error" role="alert">There is no pairing code for the current connection. <a href="/whatsapp/pair">Ask for a new one</a>.</p>`
}
<p><small>This page reloads itself and says "Linked" once it worked.</small></p>`,
    { refreshSeconds: 5 },
  );
}

export type WhatsAppAction = "unlink" | "reconnect";

export function whatsappConfirmPage(ctx: PageContext, action: WhatsAppAction, linkedNumber: string | undefined): Html {
  const title = action === "unlink" ? "Confirm: unlink WhatsApp" : "Confirm: reconnect WhatsApp";
  const text =
    action === "unlink"
      ? `This logs ${linkedNumber ?? "the bot"} out of WhatsApp (if it is linked) and deletes the saved login in data/auth/. The bot stops working until you link a phone again with the new QR code.`
      : "This connects again with the saved login. If another program is using the same login, one of them will be kicked out again.";
  return layout(
    title,
    ctx,
    html`<h1>${title}</h1>
<p>${text}</p>
<form method="post" action="/whatsapp/action">
  <input type="hidden" name="action" value="${action}">
  <button type="submit">${action === "unlink" ? "Confirm: unlink WhatsApp and delete the login" : "Confirm: reconnect"}</button>
</form>
<p><a href="/whatsapp">Cancel and go back</a></p>`,
  );
}

// ── /settings ────────────────────────────────────────────────────────────────

export function settingsPage(
  ctx: PageContext,
  d: {
    current: GroupCheck;
    groups: GroupInfo[] | undefined;
    groupsError?: string | undefined;
    notice?: string | undefined;
    error?: string | undefined;
    agentMayReject: boolean;
    timing: Timing;
    formFields: FormField[];
  },
): Html {
  return layout(
    "Settings",
    ctx,
    html`<h1>Settings</h1>
${message(d.notice, d.error)}
<h2>Guarded group now</h2>
<dl class="fields">
  <dt>WhatsApp group</dt><dd>${d.current.info?.name ?? d.current.jid ?? "none chosen"}</dd>
  <dt>Name used in messages</dt><dd>${d.current.name}</dd>
</dl>
<h2>Choose the guarded group</h2>
${
  d.groups
    ? d.groups.length === 0
      ? html`<p>The bot is not in any group. Add its number to your group in WhatsApp first.</p>`
      : html`<form method="get" action="/settings/confirm">
<table>
  <caption>Groups the bot is in (${d.groups.length})</caption>
  <thead><tr><th scope="col">Choose</th><th scope="col">Group</th><th scope="col">Members</th><th scope="col">Bot is admin</th><th scope="col">Approve new participants</th></tr></thead>
  <tbody>${d.groups.map(
    (g, i) => html`<tr>
    <td><input type="radio" id="g${i}" name="group" value="${g.jid}" required ${g.jid === d.current.jid ? html`checked` : ""}></td>
    <td><label for="g${i}">${g.name}</label></td>
    <td>${g.size}</td>
    <td>${yesNo(g.botIsAdmin)}</td>
    <td>${g.approvalRequired ? "on" : "off"}</td>
  </tr>`,
  )}</tbody>
</table>
<label for="name">Group name used in the bot's messages</label>
<input id="name" name="name" required maxlength="100" value="${d.current.source === "none" ? "" : d.current.name}">
<p><button type="submit">Review the change</button></p>
</form>
<p><a href="/settings?refresh=1">Reload the group list from WhatsApp</a></p>`
    : html`<p class="warning" role="alert">${d.groupsError ?? "Could not load the groups."}</p>`
}
${timingSection(d.timing)}
${formSection(d.formFields)}
<h2>AI agent</h2>
<form method="post" action="/settings/agent">
  <p><label><input type="checkbox" name="agent_may_reject" value="1" ${d.agentMayReject ? html`checked` : ""}> The AI agent may reject applicants</label></p>
  <p><small>Off by default: the agent can only approve or mark "Needs a human". Blacklisting always stays with the user.</small></p>
  <p><button type="submit">Save AI agent setting</button></p>
</form>`,
  );
}

export function settingsConfirmPage(
  ctx: PageContext,
  d: { current: GroupCheck; next: GroupInfo; name: string; openInOldGroup: number },
): Html {
  const switching = d.current.jid !== d.next.jid;
  const warnings = groupWarnings({ jid: d.next.jid, name: d.name, source: "dashboard", info: d.next });
  return layout(
    "Confirm: change settings",
    ctx,
    html`<h1>Confirm: change the guarded group settings</h1>
<dl class="fields">
  <dt>Group</dt><dd>${switching ? html`${d.current.info?.name ?? d.current.jid ?? "none"} → <strong>${d.next.name}</strong>` : d.next.name}</dd>
  <dt>Name in messages</dt><dd>${d.current.name === d.name ? d.name : html`${d.current.name} → <strong>${d.name}</strong>`}</dd>
</dl>
${
  switching && d.openInOldGroup > 0
    ? html`<p class="warning" role="alert">${d.openInOldGroup} open application(s) belong to the current group. They stay open: you can still approve or reject them from the dashboard, which acts in the old group. The bot stops screening new requests for the old group, sends those applicants no reminder, and still expires the ones who never reply.</p>`
    : ""
}
${warnings.map((w) => html`<p class="warning" role="alert">${w}</p>`)}
<form method="post" action="/settings">
  <input type="hidden" name="group" value="${d.next.jid}">
  <input type="hidden" name="name" value="${d.name}">
  <button type="submit">Confirm: guard ${d.next.name} as "${d.name}"</button>
</form>
<p><a href="/settings">Cancel and go back</a></p>`,
  );
}

function rangeInputs(key: "introDelaySec" | "quietMin" | "gapSec", label: string, r: { min: number; max: number }): Html {
  const lim = TIMING_LIMITS[key];
  return html`<fieldset>
  <legend>${label}</legend>
  <label for="${key}_min">From</label>
  <input id="${key}_min" name="${key}_min" type="number" min="${lim.min}" max="${lim.max}" value="${r.min}" required>
  <label for="${key}_max">To</label>
  <input id="${key}_max" name="${key}_max" type="number" min="${lim.min}" max="${lim.max}" value="${r.max}" required>
</fieldset>`;
}

function numberInput(key: keyof typeof TIMING_LIMITS, label: string, value: number): Html {
  const lim = TIMING_LIMITS[key];
  return html`<label for="${key}">${label}</label>
<input id="${key}" name="${key}" type="number" min="${lim.min}" max="${lim.max}" value="${value}" required>`;
}

export function timingSection(t: Timing): Html {
  return html`<h2>Timing</h2>
<p><small>For each range, a fresh random value is picked every time, so the bot's timing never looks automated.</small></p>
<form method="post" action="/settings/timing">
  ${rangeInputs("introDelaySec", "Delay before the intro (seconds)", t.introDelaySec)}
  ${rangeInputs("quietMin", "Quiet period after their last message, before moving them to review (minutes)", t.quietMin)}
  ${rangeInputs("gapSec", "Gap between outgoing messages (seconds)", t.gapSec)}
  ${numberInput("reminderAfterHours", "First reminder after (hours since the intro; each next reminder after the same time again)", t.reminderAfterHours)}
  ${numberInput("reminderCount", "Number of reminders (0 to 3)", t.reminderCount)}
  ${numberInput("replyDeadlineHours", "Reply deadline (hours since the intro)", t.replyDeadlineHours)}
  ${numberInput("maxPerDay", "Daily message cap", t.maxPerDay)}
  <p><button type="submit">Save timing</button></p>
</form>`;
}

export function formSection(fields: FormField[]): Html {
  const rows = [...fields, ...(fields.length < MAX_FIELDS ? [{ id: "", label: "", type: "text" as const }] : [])];
  return html`<h2>Form fields</h2>
<p><small>The intro shows these as lines to fill in. Replies that use these labels fill the fields by themselves. To remove a field, clear its label. The first Text field is used as the name.</small></p>
<form method="post" action="/settings/form">
  <div class="scroll"><table>
    <caption>Fields (${fields.length})</caption>
    <thead><tr><th scope="col">Label</th><th scope="col">Type</th></tr></thead>
    <tbody>${rows.map(
      (f, i) => html`<tr>
      <td><input type="hidden" name="id_${i}" value="${f.id}">
        <label for="label_${i}">${f.id ? `Field ${i + 1}` : "New field"}</label>
        <input id="label_${i}" name="label_${i}" value="${f.label}" maxlength="80" dir="auto"></td>
      <td><label for="type_${i}">Type</label>
        <select id="type_${i}" name="type_${i}">${FIELD_TYPES.map(
          (t) => html`<option value="${t}" ${t === f.type ? html`selected` : ""}>${FIELD_TYPE_LABELS[t]}</option>`,
        )}</select></td>
    </tr>`,
    )}</tbody>
  </table></div>
  <input type="hidden" name="count" value="${rows.length}">
  <p><button type="submit">Save form fields</button></p>
</form>`;
}
