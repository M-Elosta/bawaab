// HTML for the status, WhatsApp linking and group settings pages.
// These pages are for the user only: the server refuses them to the AI agent view. Every value is escaped by Hono's `html` template.
import { html, raw } from "hono/html";
import type { GroupInfo, LinkState, LinkStatus } from "../bot/whatsapp.ts";
import { formatPairingCode } from "../bot/whatsapp.ts";
import { FIELD_TYPE_HELP, FIELD_TYPE_LABELS, FIELD_TYPES, MAX_FIELDS, type FormField } from "../core/form.ts";
import { formatClock, formatLocal } from "../core/time.ts";
import { DEADLINE_DAYS_LIMITS, deadlineDays, TIMING_LIMITS, type Timing } from "../core/timing.ts";
import { MAX_OPENER, MAX_OPENERS, MAX_TEXT, TEXT_LABELS, type GroupTexts } from "../core/texts.ts";
import { layout, message, type PageContext } from "./views.ts";
import type { ProtectionStatus } from "../protection.ts";

type Html = ReturnType<typeof html>;

export const LINK_STATE_LABELS: Record<LinkState, string> = {
  connecting: "Connecting",
  waiting_for_link: "Waiting for link (not linked yet)",
  connected: "Connected",
  logged_out: "Logged out",
  stopped: "Stopped",
};

/** One enabled group, as WhatsApp reports it. */
export interface GroupHealth {
  jid: string;
  /** The name used in messages. */
  name: string;
  info?: GroupInfo | undefined;
  /** Why it couldn't be looked up. */
  lookupError?: string | undefined;
  /** Applications waiting on a decision. */
  waiting: number;
}

/** Plain-words problems with an enabled group. Empty when all is well. */
export function groupWarnings(g: { lookupError?: string | undefined; info?: GroupInfo | undefined }): string[] {
  if (g.lookupError) return [g.lookupError];
  if (!g.info) return ["The bot is not in this group (or the group no longer exists). Switch it off in Settings."];
  const out: string[] = [];
  if (!g.info.botIsAdmin) out.push("The bot is not an admin of this group, so it cannot approve or reject requests. Make it an admin in WhatsApp.");
  if (!g.info.approvalRequired) out.push("\"Approve new participants\" is off, so people join without being screened. Turn it on in the group settings.");
  return out;
}

/** A row on the settings page: a group the bot is in, or one it was set up for. */
export interface GroupRow {
  jid: string;
  /** The group's name in WhatsApp (undefined if the bot is no longer in it). */
  whatsappName: string | undefined;
  info?: GroupInfo | undefined;
  enabled: boolean;
  /** The name used in messages, once set up. */
  name: string | undefined;
}

function yesNo(v: boolean): string {
  return v ? "yes" : "no";
}

// ── /status ──────────────────────────────────────────────────────────────────

export interface StatusData {
  link: LinkStatus;
  linkedNumber: string | undefined;
  groups: GroupHealth[];
  outbox: {
    waiting: number;
    failed: number;
    sentToday: number;
    maxPerDay: number;
    warmupDay?: number | undefined;
    /** When the quiet hours end, if they apply now. */
    quietUntil?: string | undefined;
    /** When the next message is due (ISO), "now", or undefined if nothing is waiting. */
    nextDue?: string | undefined;
  };
  daily: { todaysFajr: string; lastRun: string | undefined; nextRun: string | "due" };
  /** Anti-ban protections (src/protection.ts), when they run. */
  protection?: ProtectionStatus | undefined;
  /** Approvals and rejections waiting: their random wait after the decision, then WhatsApp's limits. */
  groupOps: {
    waiting: number;
    nextAt?: string | undefined;
    /** The random wait after a decision (minutes). */
    delayMin?: { min: number; max: number } | undefined;
    /** Each one: an applicant number (never their text), approve or reject, and about when (ISO). */
    list?: { to: string; action: "approve" | "reject"; at: string }[] | undefined;
  };
  /** Openers (first messages to strangers): today's count and limit, the reply rate, a pause. */
  openers?: { sentToday: number; cap: number; replyRate: number | undefined; pausedUntil: string | undefined } | undefined;
  /** Every waiting message: what, to whom (an applicant number, never their text), and about when (ISO). */
  waitingList?: { kind: string; to: string; cold: boolean; at: string | undefined }[] | undefined;
  /** The two switches: Send messages, and Reply to messages and requests. */
  switches?: SwitchesData | undefined;
  notice?: string | undefined;
  error?: string | undefined;
}

export interface SwitchesData {
  sendingOff: boolean;
  /** When replies were switched off (ISO), if they are. */
  receivingOffSince?: string | undefined;
  /** Messages and join requests kept while replies are off. */
  held: number;
  /** The random wait after Start sending or turning sending back on (minutes). */
  afterConnectMin?: { min: number; max: number } | undefined;
}

/** The two on/off switches at the top of Status. Only the user can flip them. */
function switchesSection(ctx: PageContext, s: SwitchesData | undefined): Html {
  if (!s) return html``;
  const wait = s.afterConnectMin ? `a random ${s.afterConnectMin.min} to ${s.afterConnectMin.max} minutes` : "a while";
  const receivingOff = s.receivingOffSince !== undefined;
  const form = (action: string, on: boolean, label: string) =>
    ctx.role === "user" ? html`<form method="post" action="${action}"><input type="hidden" name="on" value="${on ? "1" : "0"}"><button type="submit">${label}</button></form>` : "";
  return html`<section class="card"><h2>Switches</h2>
<dl class="fields">
  <dt>Send messages</dt>
  <dd><strong>${s.sendingOff ? "Off" : "On"}</strong>. ${
    s.sendingOff
      ? `Nothing goes to WhatsApp: messages, approvals and rejections all wait, and nothing is lost. When it's turned back on, nothing goes out for ${wait}, then one by one.`
      : "Messages, approvals and rejections go out with their usual random waits."
  } ${s.sendingOff ? form("/status/sending", true, "Turn sending on") : form("/status/sending", false, "Turn sending off")}</dd>
  <dt>Reply to messages and requests</dt>
  <dd><strong>${receivingOff ? "Off" : "On"}</strong>. ${
    receivingOff
      ? html`Since ${formatLocal(s.receivingOffSince, ctx.tz)}. New messages and join requests are kept, not read and not answered (${s.held} kept so far). Nobody's 3 days run while this is off. When it's turned back on, each one is handled in order with the usual random waits, never all at once.`
      : "New messages and join requests are read and answered as usual."
  } ${receivingOff ? form("/status/receiving", true, "Turn replies on") : form("/status/receiving", false, "Turn replies off")}</dd>
</dl></section>`;
}

const RISK_LABELS: Record<string, string> = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };

/**
 * The top of Status: what the bot is doing right now and whether anything needs
 * you, in plain words. The badge in the top bar links here.
 */
function rightNowSection(ctx: PageContext, d: StatusData): Html {
  const p = d.protection;
  const lines: Html[] = [];
  const state = d.link.state;
  if (state === "connecting") {
    lines.push(html`<p class="warning" role="status"><strong>Reconnecting to WhatsApp.</strong> This usually takes a few seconds; this page reloads itself. Nothing is lost: messages, approvals and rejections wait. Once it's back, nothing goes out for a random while (see below).</p>`);
  } else if (state === "waiting_for_link") {
    lines.push(html`<p class="warning" role="alert"><strong>Not linked to WhatsApp.</strong> ${ctx.role === "user" ? html`<a href="/whatsapp">Scan the QR code</a> to link the bot's phone.` : "The user has to link the bot's phone."}</p>`);
  } else if (state === "logged_out" || state === "stopped") {
    lines.push(html`<p class="error" role="alert"><strong>${state === "logged_out" ? "WhatsApp logged the bot out." : "The WhatsApp connection stopped."}</strong> ${d.link.reason ?? ""} ${ctx.role === "user" ? html`<a href="/whatsapp">Fix it on the WhatsApp page</a>.` : ""}</p>`);
  }
  if (p?.gate) lines.push(gateSection(ctx, p, d.switches?.afterConnectMin));
  if (p?.pausedAt) lines.push(html`<p class="warning" role="alert"><strong>Sending paused because of the ban risk</strong> since ${formatLocal(p.pausedAt, ctx.tz)}. See Ban protection below.</p>`);
  if (d.switches?.sendingOff) lines.push(html`<p class="warning" role="status"><strong>Sending is turned off</strong> (Switches below).</p>`);
  if (d.switches?.receivingOffSince) lines.push(html`<p class="warning" role="status"><strong>Replies are turned off</strong> (Switches below).</p>`);
  // Only when nothing else holds sending: otherwise "it starts by itself" wouldn't be true.
  if (state === "connected" && !p?.gate && !p?.pausedAt && !d.switches?.sendingOff && p?.reconnectHoldUntil) {
    lines.push(html`<p class="notice" role="status"><strong>Connected. Sending starts at about ${formatClock(p.reconnectHoldUntil, ctx.tz)}.</strong> After every reconnect, restart or Start sending, nothing goes out for a random ${
      d.switches?.afterConnectMin ? `${d.switches.afterConnectMin.min} to ${d.switches.afterConnectMin.max} minutes` : "while"
    } (a tenth of that after a blip of under 2 minutes), on purpose, so the bot looks less like a bot. Nothing to do: it starts by itself.</p>`);
  }
  if (lines.length === 0 && state === "connected") lines.push(html`<p class="notice" role="status"><strong>Running.</strong> Nothing needs you here.</p>`);
  return html`<section class="card"><h2>Right now</h2>${lines}</section>`;
}

/** After a new link or a logout: sending waits for "Start sending". */
function gateSection(ctx: PageContext, p: ProtectionStatus | undefined, afterConnectMin?: { min: number; max: number }): Html {
  if (!p?.gate) return html``;
  return html`<p class="warning" role="alert"><strong>Sending waits for ${ctx.role === "agent" ? "the user" : "you"} to press Start sending.</strong> ${
    p.gate.reason === "new_link" ? "A phone was linked" : "WhatsApp logged the bot out"
  } at ${formatLocal(p.gate.since, ctx.tz)}, so the bot holds everything (messages, approvals, rejections) until you say go. This is on purpose after every new link, even of the same phone. Check the waiting messages under Outbox first.</p>
${
  ctx.role === "user"
    ? html`<form method="post" action="/status/start"><button type="submit" class="primary">Start sending</button></form>
<p class="hint">Nothing goes out for ${afterConnectMin ? `a random ${afterConnectMin.min} to ${afterConnectMin.max} minutes` : "a while"} after you press it, then messages go out slowly, one by one.</p>`
    : ""
}`;
}

function waitingSection(ctx: PageContext, list: StatusData["waitingList"]): Html {
  if (!list || list.length === 0) return html``;
  return html`<div class="scroll"><table class="stack">
  <caption>Waiting messages (${list.length}): about when each would go out</caption>
  <thead><tr><th scope="col">Message</th><th scope="col">To</th><th scope="col">Kind</th><th scope="col">About when</th></tr></thead>
  <tbody>${list.map(
    (m) =>
      html`<tr><td class="first">${m.kind}</td><td data-label="To">${m.to}</td><td data-label="Kind">${m.cold ? "cold (hasn't written to the bot)" : "warm (a reply)"}</td><td data-label="About when">${m.at ? formatLocal(m.at, ctx.tz) : "not scheduled"}</td></tr>`,
  )}</tbody>
</table></div>`;
}

function protectionSection(ctx: PageContext, p: ProtectionStatus | undefined, groupOps: StatusData["groupOps"]): Html {
  return html`<section class="card"><h2>Ban protection</h2>
${
  p
    ? html`<dl class="fields">
  <dt>Ban risk</dt><dd><strong>${RISK_LABELS[p.risk] ?? p.risk}</strong> (score ${p.score} of 100)</dd>
  <dt>Why</dt><dd><ul>${p.reasons.map((r) => html`<li>${r}</li>`)}</ul></dd>
  <dt>What happens</dt><dd>${p.recommendation}</dd>
  ${p.newContactsBlockedUntil ? html`<dt>New contacts</dt><dd>New contacts blocked until ${formatLocal(p.newContactsBlockedUntil, ctx.tz)}. Replies to people who wrote still go out.</dd>` : ""}
  ${p.reconnectHoldUntil ? html`<dt>After connecting</dt><dd>Nothing goes out until ${formatLocal(p.reconnectHoldUntil, ctx.tz)}, replies included.</dd>` : ""}
</dl>
${
  p.pausedAt
    ? html`<p class="warning" role="alert">Sending is paused since ${formatLocal(p.pausedAt, ctx.tz)}: messages, approvals and rejections wait.${p.risk === "critical" ? " Stop for 24 to 48 hours before reconnecting." : ""}</p>
${
  ctx.role === "user"
    ? p.canResume
      ? html`<form method="post" action="/status/resume"><button type="submit">Resume sending</button></form>`
      : html`<p><button type="button" disabled>Resume sending</button></p><p class="hint">Possible once the score is below 40. It goes down by itself over time.</p>`
    : ""
}`
    : ""
}`
    : html`<p>Not running.</p>`
}
<h3>Approvals and rejections</h3>
<dl class="fields">
  <dt>Approvals and rejections waiting</dt><dd>${groupOps.waiting}${groupOps.nextAt ? html`, next at about ${formatLocal(groupOps.nextAt, ctx.tz)}` : ""}</dd>
</dl>
<p class="hint">${
    groupOps.delayMin ? `Each waits ${formatMinutes(groupOps.delayMin.min)} to ${formatMinutes(groupOps.delayMin.max)} after the decision, never in the quiet hours. Then ` : ""
  }WhatsApp allows at most 3 per 10 minutes, 30 to 120 seconds apart.</p>
${groupOpsSection(ctx, groupOps.list)}</section>`;
}

function groupOpsSection(ctx: PageContext, list: StatusData["groupOps"]["list"]): Html {
  if (!list || list.length === 0) return html``;
  return html`<div class="scroll"><table class="stack">
  <caption>Approvals and rejections waiting (${list.length}): about when each goes to WhatsApp</caption>
  <thead><tr><th scope="col">Applicant</th><th scope="col">Action</th><th scope="col">About when</th></tr></thead>
  <tbody>${list.map(
    (o) => html`<tr><td class="first">${o.to}</td><td data-label="Action">${o.action === "approve" ? "approve" : "reject"}</td><td data-label="About when">${formatLocal(o.at, ctx.tz)}</td></tr>`,
  )}</tbody>
</table></div>`;
}

export function statusPage(ctx: PageContext, d: StatusData): Html {
  return layout(
    "Status",
    ctx,
    html`<h1>Status</h1>
${message(d.notice, d.error)}
${rightNowSection(ctx, d)}
${switchesSection(ctx, d.switches)}
<section class="card"><h2>WhatsApp</h2>
<dl class="fields">
  <dt>State</dt><dd>${LINK_STATE_LABELS[d.link.state]} since ${formatLocal(d.link.since, ctx.tz)}</dd>
  ${d.link.reason ? html`<dt>Reason</dt><dd>${d.link.reason}</dd>` : ""}
  <dt>Linked number</dt><dd>${d.linkedNumber ?? "not linked"}</dd>
</dl>
${d.link.state !== "connected" ? html`<p class="warning" role="alert">WhatsApp is not connected. Nothing is sent and no requests are handled until it is.</p>` : ""}
${ctx.role === "user" ? html`<p><a href="/whatsapp">Manage the WhatsApp link</a></p>` : ""}
</section>

<section class="card"><h2>Groups being screened</h2>
${
  d.groups.length === 0
    ? html`<p class="warning" role="alert">No group is switched on, so join requests are ignored.${ctx.role === "user" ? html` Switch one on in <a href="/settings">Settings</a>.` : ""}</p>`
    : d.groups.map((g) => {
        const warnings = groupWarnings(g);
        return html`<h3 dir="auto">${g.info?.name ?? g.name}</h3>
<dl class="fields">
  <dt>Name used in messages</dt><dd dir="auto">${g.name}</dd>
  ${
    g.info
      ? html`<dt>Members</dt><dd>${g.info.size}</dd>
  <dt>Bot is admin</dt><dd>${yesNo(g.info.botIsAdmin)}</dd>
  <dt>Approve new participants</dt><dd>${g.info.approvalRequired ? "on" : "off"}</dd>`
      : ""
  }
  <dt>Waiting for a decision</dt><dd>${g.waiting}</dd>
</dl>
${warnings.map((w) => html`<p class="warning" role="alert">${w}</p>`)}`;
      })
}
${ctx.role === "user" ? html`<p><a href="/settings">Change which groups are screened</a></p>` : ""}
</section>

<section class="card"><h2>Outbox</h2>
<dl class="fields">
  ${d.outbox.quietUntil ? html`<dt>Quiet hours</dt><dd>Quiet hours until ${formatClock(d.outbox.quietUntil, ctx.tz)}</dd>` : ""}
  <dt>Messages waiting</dt><dd>${d.outbox.waiting}</dd>
  ${d.outbox.waiting > 0 ? html`<dt>Next message due</dt><dd>${d.outbox.nextDue === "now" ? "now" : d.outbox.nextDue ? formatLocal(d.outbox.nextDue, ctx.tz) : "not scheduled"}</dd>` : ""}
  <dt>Sent today</dt><dd>${d.outbox.sentToday} of ${d.outbox.maxPerDay}</dd>
  ${d.outbox.warmupDay ? html`<dt>Warm-up</dt><dd>day ${d.outbox.warmupDay} of 14, today's cap ${d.outbox.maxPerDay}</dd>` : ""}
  <dt>Failed (gave up)</dt><dd>${d.outbox.failed}</dd>
</dl>
${waitingSection(ctx, d.waitingList)}
${
  d.openers
    ? html`<h3>Openers (first messages to people who haven't written)</h3>
<dl class="fields">
  <dt>Today</dt><dd>${d.openers.sentToday} of ${d.openers.cap}, extra ones wait for tomorrow</dd>
  <dt>Reply rate</dt><dd>${
    d.openers.replyRate === undefined ? "not enough openers yet (needs 10 that had a day to get a reply)" : `${Math.round(d.openers.replyRate * 100)}% of the last 10 got a reply`
  }</dd>
  ${d.openers.pausedUntil ? html`<dt>Paused</dt><dd>Openers paused until ${formatLocal(d.openers.pausedUntil, ctx.tz)}: fewer than 30% of the last 10 got a reply. Replies still go out.</dd>` : ""}
</dl>`
    : ""
}
</section>

${protectionSection(ctx, d.protection, d.groupOps)}

<section class="card"><h2>Daily job</h2>
<dl class="fields">
  <dt>Today's Fajr</dt><dd>${d.daily.todaysFajr}</dd>
  <dt>Last run</dt><dd>${d.daily.lastRun ?? "never"}</dd>
  <dt>Next run</dt><dd>${d.daily.nextRun === "due" ? "now (as soon as WhatsApp is connected)" : d.daily.nextRun}</dd>
</dl></section>`,
    // While reconnecting, look again soon so the page shows when it's back.
    // To plain /status, so a one-time notice ("Sending started") doesn't come back with every reload.
    d.link.state === "connecting" ? { refreshSeconds: 10, refreshUrl: "/status" } : {},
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
  <button type="submit" class="danger">Unlink this WhatsApp</button>
</form>
<p class="hint">Only to change the bot's phone or start over: unlinking logs this number out of Bawwab and deletes the saved login, so you'd have to scan a new QR code. If it's only offline, use Reconnect instead (it shows here when the connection stops).</p>`;
  } else if (link.state === "waiting_for_link") {
    body = html`<p>Not linked yet. On the bot's phone: <strong>WhatsApp &gt; Settings &gt; Linked devices &gt; Link a device</strong>, then scan this code.</p>
<div class="qr">${d.qrSvg ? raw(d.qrSvg) : html`<p>Waiting for a QR code...</p>`}</div>
<p class="hint">The code changes every few seconds. This page reloads itself.</p>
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
  return settingsLayout(
    "WhatsApp link",
    ctx,
    "whatsapp",
    html`${message(d.notice, d.error)}
<section class="card">
<h2>${LINK_STATE_LABELS[link.state]}</h2>
${body}
</section>`,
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
<p class="hint">This page reloads itself and says "Linked" once it worked.</p>`,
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

export const SETTINGS_TABS = {
  groups: { label: "Groups", href: "/settings" },
  timing: { label: "Timing", href: "/settings/timing" },
  alerts: { label: "Alerts", href: "/settings/alerts" },
  agent: { label: "AI agent", href: "/settings/agent" },
  whatsapp: { label: "WhatsApp link", href: "/whatsapp" },
  data: { label: "Export and import", href: "/export" },
} as const;

export type SettingsTab = keyof typeof SETTINGS_TABS;

/** The tab bar on every settings page (the WhatsApp link and export pages included). */
export function settingsTabs(active: SettingsTab): Html {
  return html`<nav class="tabs" aria-label="Settings">
  <ul>${(Object.keys(SETTINGS_TABS) as SettingsTab[]).map(
    (t) => html`<li><a href="${SETTINGS_TABS[t].href}" ${t === active ? html`aria-current="page"` : ""}>${SETTINGS_TABS[t].label}</a></li>`,
  )}</ul>
</nav>`;
}

function settingsLayout(title: string, ctx: PageContext, tab: SettingsTab, body: Html, opts: { refreshSeconds?: number } = {}): Html {
  return layout(title, ctx, html`<h1>Settings: ${title}</h1>${settingsTabs(tab)}${body}`, opts);
}

/** A group row on the Groups tab, with its label and why it can't be switched on (if so). */
export interface GroupListRow extends GroupRow {
  label: string;
  cannotSwitchOn: string | undefined;
}

export const GROUP_SEARCH_LIMIT = 50;

function groupTable(caption: string, rows: GroupListRow[], search: { q: string; adminOnly: boolean }): Html {
  return html`<div class="scroll"><table class="stack">
  <caption>${caption}</caption>
  <thead><tr><th scope="col">Group</th><th scope="col">Members</th><th scope="col">Bot is admin</th><th scope="col">Approve new participants</th><th scope="col">Screening</th><th scope="col">Messages and form</th></tr></thead>
  <tbody>${rows.map(
    (r) => html`<tr>
    <td dir="auto" class="first">${r.label}${r.whatsappName === undefined ? html` <small>(the bot is no longer in this group)</small>` : ""}</td>
    <td data-label="Members">${r.info ? r.info.size : ""}</td>
    <td data-label="Bot is admin">${r.info ? yesNo(r.info.botIsAdmin) : ""}</td>
    <td data-label="Approve new participants">${r.info ? (r.info.approvalRequired ? "on" : "off") : ""}</td>
    <td data-label="Screening"><form method="post" action="/settings/groups/toggle">
      <input type="hidden" name="jid" value="${r.jid}">
      <input type="hidden" name="enable" value="${r.enabled ? "0" : "1"}">
      <input type="hidden" name="q" value="${search.q}">
      ${search.adminOnly ? html`<input type="hidden" name="admin" value="1">` : ""}
      <strong>${r.enabled ? "On" : "Off"}</strong>
      ${
        !r.enabled && r.cannotSwitchOn
          ? html`<button type="submit" disabled aria-describedby="why-${r.jid}">Switch on</button> <small id="why-${r.jid}">Can't switch on: ${r.cannotSwitchOn}.</small>`
          : html`<button type="submit">${r.enabled ? "Switch off" : "Switch on"}</button>`
      }
    </form></td>
    <td><a href="/settings/groups/${encodeURIComponent(r.jid)}">Edit messages and form</a></td>
  </tr>`,
  )}</tbody>
</table></div>`;
}

export function groupsSettingsPage(
  ctx: PageContext,
  d: {
    screened: GroupListRow[];
    /** All groups not screened, before the search. */
    otherCount: number;
    /** Search results among the other groups, or undefined before a search. */
    results: GroupListRow[] | undefined;
    search: { q: string; adminOnly: boolean };
    groupsError?: string | undefined;
    notice?: string | undefined;
    error?: string | undefined;
  },
): Html {
  const searched = d.results !== undefined;
  return settingsLayout(
    "Groups",
    ctx,
    "groups",
    html`${message(d.notice, d.error)}
<p class="hint">Only groups switched on are screened. Join requests for all other groups are ignored completely. A group can be switched on only when the bot is an admin and "Approve new participants" is on.</p>
${d.groupsError ? html`<p class="warning" role="alert">${d.groupsError}</p>` : ""}
<section class="card">
<h2>Screened groups</h2>
${d.screened.length === 0 ? html`<p>No group is switched on yet. Find one below and switch it on.</p>` : groupTable(`Screened (${d.screened.length})`, d.screened, d.search)}
</section>
<section class="card">
<h2>Other groups (${d.otherCount})</h2>
<form method="get" action="/settings" class="filters">
  <label for="gq">Search by name</label>
  <input id="gq" name="q" value="${d.search.q}" maxlength="100" dir="auto">
  <label><input type="checkbox" name="admin" value="1" ${d.search.adminOnly ? html`checked` : ""}> Only groups where the bot is admin</label>
  <input type="hidden" name="search" value="1">
  <button type="submit">Search</button>
</form>
${
  !searched
    ? html`<p class="hint">Search to see them. Leave the box empty to list them all.</p>`
    : d.results!.length === 0
      ? html`<p>No group matches.</p>`
      : html`${groupTable(
          d.results!.length > GROUP_SEARCH_LIMIT ? `Matches: showing ${GROUP_SEARCH_LIMIT} of ${d.results!.length}` : `Matches (${d.results!.length})`,
          d.results!.slice(0, GROUP_SEARCH_LIMIT),
          d.search,
        )}${d.results!.length > GROUP_SEARCH_LIMIT ? html`<p class="hint">Type more of the name to narrow it down.</p>` : ""}`
}
<p><a href="/settings?refresh=1">Reload the group list from WhatsApp</a></p>
</section>`,
  );
}

/** 180 -> "3 hours", 90 -> "1 hour 30 minutes", 10 -> "10 minutes". */
const part = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function formatMinutes(total: number): string {
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  const parts = [d ? part(d, "day") : "", h ? part(h, "hour") : "", m ? part(m, "minute") : ""].filter(Boolean);
  return parts.length ? parts.join(" ") : part(0, "minute");
}

/** Seconds as people say them: "45 seconds", "2 minutes 30 seconds", "1 hour". */
export function formatSeconds(total: number): string {
  if (total < 60) return part(total, "second");
  const s = total % 60;
  return s ? `${formatMinutes(Math.floor(total / 60))} ${part(s, "second")}` : formatMinutes(total / 60);
}

function rangeInputs(
  key:
    | "quietMin"
    | "gapSec"
    | "coldGapMin"
    | "warmDelayMin"
    | "releaseColdMin"
    | "openerDelayMin"
    | "morningMin"
    | "readDelaySec"
    | "groupOpGapSec"
    | "decisionDelayMin"
    | "afterConnectMin",
  label: string, r: { min: number; max: number }): Html {
  const lim = TIMING_LIMITS[key];
  return html`<fieldset>
  <legend>${label}</legend>
  <label for="${key}_min">From</label>
  <input id="${key}_min" name="${key}_min" type="number" min="${lim.min}" max="${lim.max}" value="${r.min}" required>
  <label for="${key}_max">To</label>
  <input id="${key}_max" name="${key}_max" type="number" min="${lim.min}" max="${lim.max}" value="${r.max}" required>
</fieldset>`;
}

function numberInput(key: string, value: number, lim: { min: number; max: number }, label: string): Html {
  return html`<input id="${key}" name="${key}" type="number" min="${lim.min}" max="${lim.max}" value="${value}" required aria-label="${label}">`;
}

export function timingPage(
  ctx: PageContext,
  d: {
    timing: Timing;
    /** Whether the advanced settings differ from the defaults. */
    advancedChanged: boolean;
    warmup: { enabled: boolean; day: number | undefined; cap: number };
    notice?: string | undefined;
    error?: string | undefined;
  },
): Html {
  const t = d.timing;
  const days = deadlineDays(t.replyDeadlineHours);
  return settingsLayout(
    "Timing",
    ctx,
    "timing",
    html`${message(d.notice, d.error)}
<section class="card">
<form method="post" action="/settings/timing">
  <p class="sentence">Close requests after ${numberInput("replyDeadlineDays", days, DEADLINE_DAYS_LIMITS, "Days before a request with no reply is closed")} days with no reply</p>
  ${t.replyDeadlineHours !== days * 24 ? html`<p class="hint">Now ${t.replyDeadlineHours} hours. Saving sets it to whole days.</p>` : ""}
  <p class="hint">No reminders: someone who hasn't written gets one short opener, never a second message.</p>
  <p class="sentence">Send at most ${numberInput("maxPerDay", t.maxPerDay, TIMING_LIMITS.maxPerDay, "Most messages sent a day")} messages a day</p>
  <details open>
    <summary>All timing settings ${d.advancedChanged ? html`<span class="tag">Changed from the defaults</span>` : ""}</summary>
    <p class="hint">For each range, a fresh random value is picked every time, so the bot's timing never looks automated. No wait is ever zero. Big numbers are fine: 600 minutes is 10 hours, 2880 minutes is 2 days.</p>
    ${rangeInputs("afterConnectMin", "After linking a phone, reconnecting, restarting, Start sending or turning sending back on: nothing goes out for (minutes)", t.afterConnectMin)}
    <p class="hint">Now ${formatMinutes(t.afterConnectMin.min)} to ${formatMinutes(t.afterConnectMin.max)}. After a short blip (offline under 2 minutes), a tenth of this. Then the first message waits a little more (see "When sending starts again" below), and the rest go one by one.</p>
    ${rangeInputs("openerDelayMin", "Opener: after a join request from someone who hasn't written (minutes)", t.openerDelayMin)}
    <p class="hint">Now ${formatMinutes(t.openerDelayMin.min)} to ${formatMinutes(t.openerDelayMin.max)}. If they write first, there's no opener.</p>
    ${rangeInputs("morningMin", "Opener, reply, approval or rejection that would fall in the quiet hours: this long after they end instead (minutes)", t.morningMin)}
    <p class="hint">Now ${formatMinutes(t.morningMin.min)} to ${formatMinutes(t.morningMin.max)} after the quiet hours end.</p>
    <fieldset>
      <legend>Openers a day (new contacts)</legend>
      <label for="openersPerDayNew">For a newly linked number</label>
      <input id="openersPerDayNew" name="openersPerDayNew" type="number" min="${TIMING_LIMITS.openersPerDayNew.min}" max="${TIMING_LIMITS.openersPerDayNew.max}" value="${t.openersPerDayNew}" required>
      <label for="newNumberDays">A number counts as new for (days after linking)</label>
      <input id="newNumberDays" name="newNumberDays" type="number" min="${TIMING_LIMITS.newNumberDays.min}" max="${TIMING_LIMITS.newNumberDays.max}" value="${t.newNumberDays}" required>
      <label for="openersPerDay">After that</label>
      <input id="openersPerDay" name="openersPerDay" type="number" min="${TIMING_LIMITS.openersPerDay.min}" max="${TIMING_LIMITS.openersPerDay.max}" value="${t.openersPerDay}" required>
      <p class="hint">Extra ones wait for the next day. If fewer than 30% of the last 10 openers get a reply, openers pause for 24 hours.</p>
    </fieldset>
    ${rangeInputs("quietMin", "Quiet period after their last message, before moving them to review (minutes)", t.quietMin)}
    <p class="hint">Now ${formatMinutes(t.quietMin.min)} to ${formatMinutes(t.quietMin.max)}.</p>
    ${rangeInputs("gapSec", "Gap between outgoing messages (seconds)", t.gapSec)}
    <p class="hint">Now ${formatSeconds(t.gapSec.min)} to ${formatSeconds(t.gapSec.max)}.</p>
    <p class="hint">Every delay is picked on a bell curve: most picks land near the middle of the range, never outside it.</p>
    <fieldset>
      <legend>Quiet hours: no messages of any kind between these times</legend>
      <label for="quietStart">From</label>
      <input id="quietStart" name="quietStart" type="time" value="${t.quietHours.start}" required>
      <label for="quietEnd">To</label>
      <input id="quietEnd" name="quietEnd" type="time" value="${t.quietHours.end}" required>
      <p class="hint">Messages due in this time wait and go out after it ends, spread out with the normal gaps. Make both times the same for no quiet hours.</p>
    </fieldset>
    ${rangeInputs("coldGapMin", "Gap between cold messages: openers, to people who haven't written to the bot (minutes)", t.coldGapMin)}
    <p class="hint">Now ${formatMinutes(t.coldGapMin.min)} to ${formatMinutes(t.coldGapMin.max)}.</p>
    ${rangeInputs("warmDelayMin", "Delay before a warm message: replies to someone who wrote to the bot, like \"received\" and your messages from the dashboard (minutes)", t.warmDelayMin)}
    <p class="hint">Now ${formatMinutes(t.warmDelayMin.min)} to ${formatMinutes(t.warmDelayMin.max)}. Warm messages go before cold ones, and never closer than this to each other.</p>
    ${rangeInputs("releaseColdMin", "When sending starts again after any pause (quiet hours, Start sending, a hold or lock ending): the first cold message, and each approval or rejection that waited, goes this many minutes later (minutes)", t.releaseColdMin)}
    <p class="hint">Now ${formatMinutes(t.releaseColdMin.min)} to ${formatMinutes(t.releaseColdMin.max)}. Waiting messages never go out together, and never right away.</p>
    ${rangeInputs("readDelaySec", "Mark an applicant's message as read after (seconds)", t.readDelaySec)}
    <p class="hint">Now ${formatSeconds(t.readDelaySec.min)} to ${formatSeconds(t.readDelaySec.max)}.</p>
    ${rangeInputs("decisionDelayMin", "Approvals and rejections (blacklist ones too): wait after the decision before WhatsApp is told (minutes)", t.decisionDelayMin)}
    <p class="hint">Now ${formatMinutes(t.decisionDelayMin.min)} to ${formatMinutes(t.decisionDelayMin.max)}. Never instant, and never in the quiet hours.</p>
    ${rangeInputs("groupOpGapSec", "Between two approvals or rejections in WhatsApp (seconds; at most 3 per 10 minutes)", t.groupOpGapSec)}
    <p class="hint">Now ${formatSeconds(t.groupOpGapSec.min)} to ${formatSeconds(t.groupOpGapSec.max)}.</p>
    <fieldset>
      <legend>Warm-up for a new number</legend>
      <p>${d.warmup.day ? `Warming up: day ${d.warmup.day} of 14, today's cap is ${d.warmup.cap} messages.` : "Not warming up now."}</p>
      <label><input type="checkbox" name="warmup_enabled" value="1" ${d.warmup.enabled ? html`checked` : ""}> After a new phone is linked, start the daily cap at 20 and raise it to the normal cap over 14 days</label>
      <label><input type="checkbox" name="warmup_start_now" value="1"> Start a warm-up now</label>
    </fieldset>
  </details>
  <p><button type="submit" class="primary">Save timing</button></p>
</form>
</section>`,
  );
}

export function alertsPage(
  ctx: PageContext,
  d: { alertUrl: string | undefined; notifyAdminOnReview: boolean; notice?: string | undefined; error?: string | undefined },
): Html {
  return settingsLayout(
    "Alerts",
    ctx,
    "alerts",
    html`${message(d.notice, d.error)}
<section class="card">
<form method="post" action="/settings/alerts">
  <label for="alert_url">Alert URL: an ntfy topic (like https://ntfy.sh/your-secret-topic) or any webhook. Leave empty for no alerts.</label>
  <input id="alert_url" name="alert_url" type="url" maxlength="500" value="${d.alertUrl ?? ""}">
  <p class="hint">Sent when WhatsApp is disconnected for more than 10 minutes, when it logs the bot out, when a group loses its admin or approval setting, and when messages fail to send. Each alert is sent once until it clears. The alert text never contains applicant details.</p>
  <p><label><input type="checkbox" name="notify_review" value="1" ${d.notifyAdminOnReview ? html`checked` : ""}> Also send me (ADMIN_PHONE) a WhatsApp message each time someone reaches Needs review</label></p>
  <p><button type="submit" class="primary">Save alerts</button></p>
</form>
</section>`,
  );
}

export function agentPage(ctx: PageContext, d: { agentMayReject: boolean; notice?: string | undefined }): Html {
  return settingsLayout(
    "AI agent",
    ctx,
    "agent",
    html`${message(d.notice)}
<section class="card">
<form method="post" action="/settings/agent">
  <p><label><input type="checkbox" name="agent_may_reject" value="1" ${d.agentMayReject ? html`checked` : ""}> The AI agent may reject applicants</label></p>
  <p class="hint">Off by default: the agent can only approve or mark "Needs a human". Blacklisting always stays with the user.</p>
  <p><button type="submit" class="primary">Save AI agent setting</button></p>
</form>
</section>
<section class="card"><h2>The agent's browser</h2>
<p>There is no sign-in. To give your AI agent its limited rights, open <a href="/agent-mode">AI agent view</a> once in the browser profile the agent uses (never your own) and switch it there.</p>
</section>`,
  );
}

export function groupSettingsPage(
  ctx: PageContext,
  d: {
    row: GroupRow;
    label: string;
    conf: { jid: string; enabled: boolean; name: string; form: FormField[]; texts: GroupTexts };
    /** What {DEADLINE} becomes now, like "3 days". */
    deadline: string;
    /** "To join: send a join request, then message +974… (https://wa.me/…)", or undefined if not linked. */
    joinText?: string | undefined;
    notice?: string | undefined;
    error?: string | undefined;
  },
): Html {
  const { conf } = d;
  const jid = encodeURIComponent(conf.jid);
  // Texts below the form fields belong to the messages form through the form="" attribute (plain HTML).
  const area = (key: "intro" | "intro2" | "intro3" | "reminder" | "received" | "alsoReceived", rows: number, outside = false) => html`<label for="${key}">${TEXT_LABELS[key]}</label>
  <textarea id="${key}" name="${key}" rows="${rows}" maxlength="${MAX_TEXT}" dir="auto" ${outside ? html`form="texts-form"` : html`required`}>${conf.texts[key]}</textarea>`;
  const optional = (key: "approved" | "rejected" | "expired") => html`<fieldset>
  <legend>${TEXT_LABELS[key]}</legend>
  <label><input type="checkbox" name="${key}_on" value="1" form="texts-form" ${conf.texts[key].on ? html`checked` : ""}> Send this message</label>
  <label for="${key}">Text</label>
  <textarea id="${key}" name="${key}" rows="2" maxlength="${MAX_TEXT}" dir="auto" form="texts-form">${conf.texts[key].text}</textarea>
</fieldset>`;
  return layout(
    "Group messages and form",
    ctx,
    html`<h1>Messages and form: <span dir="auto">${d.label}</span></h1>
${message(d.notice, d.error)}
<p>Screening is <strong>${conf.enabled ? "on" : "off"}</strong> for this group. <a href="/settings">Back to Settings</a></p>
<section class="card">
<h2>Messages</h2>
<p class="hint">Placeholders: {GROUP_NAME} is the name below, {FORM} is the form lines, {DEADLINE} is how long they have to reply (now "${d.deadline}", set on the Timing page). The intro must contain {FORM}.</p>
<form method="post" action="/settings/groups/${jid}" id="texts-form">
  <label for="name">Group name used in messages</label>
  <input id="name" name="name" required maxlength="100" value="${conf.name}" dir="auto">
  ${area("intro", 12)}
  ${area("received", 2)}
  <label for="openers">Openers: one per line, up to ${MAX_OPENERS}</label>
  <textarea id="openers" name="openers" rows="5" maxlength="${MAX_OPENERS * (MAX_OPENER + 1)}" dir="auto" required>${conf.texts.openers.join("\n")}</textarea>
  <p class="hint">When someone asks to join and hasn't written to the bot, it sends one of these, picked at random (never the same one twice in a row). No form: the intro with the form goes only after they reply. Keep them short. {GROUP_NAME} works here too.</p>
  <p><button type="submit" class="primary">Save messages</button></p>
  <p class="hint">Saves the messages under "More messages" too.</p>
</form>
</section>
<section class="card">
<h2>Text for the group link and description</h2>
${
  d.joinText
    ? html`<label for="join-text">Post this with the group link and in the group description, so people write to the bot first (select it, then copy)</label>
<textarea id="join-text" readonly rows="3" dir="auto">${d.joinText}</textarea>`
    : html`<p>Link WhatsApp first: this needs the bot's number.</p>`
}
</section>
${formSection(conf.form, `/settings/groups/${jid}/form`)}
<section class="card">
<details>
  <summary>More messages: intro versions, also received, approved, rejected, expired</summary>
  <p class="hint">Up to two more versions of the intro, worded differently. Each applicant gets one of the versions in use, picked at random, so not everyone receives the exact same text. Leave a version empty to not use it. Each version must contain {FORM}.</p>
  ${area("intro2", 8, true)}
  ${area("intro3", 8, true)}
  ${area("alsoReceived", 2, true)}
  ${optional("approved")}
  ${optional("rejected")}
  ${optional("expired")}
  <p><button type="submit" form="texts-form" class="primary">Save messages</button></p>
</details>
</section>`,
  );
}

export function formSection(fields: FormField[], action: string): Html {
  const rows = [...fields, ...(fields.length < MAX_FIELDS ? [{ id: "", label: "", type: "text" as const }] : [])];
  return html`<section class="card">
<h2>Form fields</h2>
<p class="hint">The intro shows these as lines to fill in. Replies that use these labels fill the fields by themselves. To remove a field, clear its label. A form can have one Name, one ID and one Graduation year field.</p>
<form method="post" action="${action}">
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
  <p><strong>What each type checks:</strong></p>
  <ul class="types">${FIELD_TYPES.map((t) => html`<li>${FIELD_TYPE_HELP[t]}</li>`)}</ul>
  <input type="hidden" name="count" value="${rows.length}">
  <p><button type="submit" class="primary">Save form fields</button></p>
</form>
</section>`;
}
