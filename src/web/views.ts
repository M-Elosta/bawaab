// HTML for the dashboard. Plain server-rendered pages, no JavaScript.
//
// SAFETY: every value goes through Hono's `html` template, which escapes it.
// Never use `raw()` on anything that came from an applicant.
// Text that people typed gets dir="auto", so Arabic shows right to left.
import { html } from "hono/html";
import type { LinkState } from "../bot/whatsapp.ts";
import type { BlacklistEntry } from "../core/blacklist.ts";
import { ACTOR_LABELS, STATE_LABELS, STATES, type DashboardAction, type Role, type State } from "../core/states.ts";
import { formatLocal } from "../core/time.ts";
import type { FormField } from "../core/form.ts";
import { WIPED, type AppEvent, type Application, type FieldEdit, type StoredMessage } from "../db/queries.ts";

type Html = ReturnType<typeof html>;

export interface PageContext {
  tz: string;
  /** Who is signed in. Undefined on the login page. */
  role?: Role | undefined;
  /** WhatsApp connection state, for the status badge. */
  linkState?: LinkState | undefined;
  /** Applications waiting on a decision (Needs review + Needs a human). */
  waiting?: number | undefined;
}

const CSS = `
* { box-sizing: border-box; }
body { font-family: system-ui, sans-serif; margin: 0; color: #1a1a1a; background: #fafafa; line-height: 1.45; }
header { background: #0d3b2e; color: #fff; padding: .5rem 1rem; display: flex; gap: .4rem 1.2rem; align-items: center; flex-wrap: wrap; }
header a { color: #fff; }
header .brand { font-weight: bold; }
header .right { margin-left: auto; display: flex; gap: .8rem; align-items: center; flex-wrap: wrap; }
header form { margin: 0; }
header form button { background: none; border: 1px solid #fff8; color: #fff; padding: .15rem .5rem; margin: 0; font-size: .9rem; border-radius: .3rem; cursor: pointer; }
.badge { display: inline-block; min-width: 1.4em; padding: 0 .4em; border-radius: 1em; background: #d32f2f; color: #fff; font-size: .8rem; font-weight: bold; text-align: center; }
.bot { display: inline-block; padding: .1rem .55rem; border-radius: 1em; font-size: .85rem; font-weight: bold; }
.bot.ok { background: #2e7d32; color: #fff; }
.bot.warn { background: #f9a825; color: #1a1a1a; }
.bot.down { background: #d32f2f; color: #fff; }
.role { font-size: .9rem; opacity: .9; }
main { padding: 1rem; max-width: 70rem; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; background: #fff; }
th, td { border: 1px solid #ccc; padding: .35rem .5rem; text-align: start; vertical-align: top; }
th { background: #eee; }
caption { text-align: start; font-weight: bold; padding: .4rem 0; }
nav.tabs ul { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: .4rem; }
nav.tabs a { display: inline-block; padding: .3rem .6rem; border: 1px solid #999; border-radius: .3rem; text-decoration: none; color: #1a1a1a; background: #fff; }
nav.tabs a[aria-current="page"] { background: #0d3b2e; color: #fff; }
.untrusted { border: 2px dashed #b00020; padding: .5rem; background: #fff5f5; }
.untrusted h2 { margin-top: 0; font-size: 1rem; color: #b00020; }
.untrusted pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; font-family: inherit; }
.notice { padding: .6rem; border-inline-start: 4px solid #0d3b2e; background: #e8f3ef; }
.error { padding: .6rem; border-inline-start: 4px solid #b00020; background: #fdecee; }
.warning { padding: .6rem; border-inline-start: 4px solid #b26a00; background: #fff4e0; }
.qr svg { width: 280px; height: 280px; max-width: 100%; background: #fff; }
.code { font-size: 2rem; font-family: ui-monospace, monospace; letter-spacing: .15em; }
form button, .button { font-size: 1rem; padding: .45rem .9rem; margin: .2rem .4rem .2rem 0; cursor: pointer; }
label { display: block; font-weight: bold; margin-top: .6rem; }
input[type=text], input[type=password], input:not([type]), select, textarea { font-size: 1rem; padding: .35rem; max-width: 100%; }
textarea { width: 100%; max-width: 40rem; min-height: 4rem; }
dl.fields { display: grid; grid-template-columns: max-content 1fr; gap: .2rem 1rem; }
dl.fields dt { font-weight: bold; }
dl.fields dd { margin: 0; overflow-wrap: anywhere; }
ol.thread { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: .4rem; }
ol.thread li { max-width: 85%; padding: .4rem .6rem; border-radius: .5rem; border: 1px solid #ddd; }
ol.thread li.in { align-self: flex-start; background: #fff; }
ol.thread li.out { align-self: flex-end; background: #e8f3ef; }
ol.thread .meta { font-size: .8rem; color: #555; }
ol.thread pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: .2rem 0 0; font-family: inherit; }
.source { font-size: .85rem; color: #555; }
td input:not([type=checkbox]):not([type=hidden]), td select { width: 100%; }
@media (max-width: 40rem) {
  main { padding: .6rem; }
  dl.fields { grid-template-columns: 1fr; }
  dl.fields dd { margin-bottom: .4rem; }
  form button { width: 100%; margin: .25rem 0; }
  header .right { margin-left: 0; }
}
`;

/** "(3) Needs review · Bawwab": the count of applications waiting shows in the browser tab. */
export function pageTitle(title: string, waiting: number | undefined): string {
  return `${waiting ? `(${waiting}) ` : ""}${title} · Bawwab`;
}

function botBadge(state: LinkState | undefined): Html {
  if (state === "connected") return html`<span class="bot ok" role="status">Bot running</span>`;
  if (state === "connecting") return html`<span class="bot warn" role="status">Bot reconnecting</span>`;
  return html`<span class="bot down" role="status">Bot offline</span>`;
}

export function layout(title: string, ctx: PageContext, body: Html, opts: { refreshSeconds?: number } = {}): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${opts.refreshSeconds ? html`<meta http-equiv="refresh" content="${opts.refreshSeconds}">` : ""}
<title>${pageTitle(title, ctx.waiting)}</title>
<style>${CSS}</style>
</head>
<body>
<header>
  <span class="brand">Bawwab</span>
  ${
    ctx.role
      ? html`<a href="/">Applications</a>${ctx.waiting ? html` <span class="badge" aria-label="${ctx.waiting} waiting for a decision">${ctx.waiting}</span>` : ""}
  <a href="/blacklist">Blacklist</a>
  <a href="/status">Status</a>
  ${ctx.role === "user" ? html`<a href="/settings">Settings</a>` : ""}
  <span class="right">
    ${botBadge(ctx.linkState)}
    <span class="role">Signed in as ${ctx.role === "user" ? "User" : "AI agent"}</span>
    <form method="post" action="/logout"><button type="submit">Log out</button></form>
  </span>`
      : ""
  }
</header>
<main>
${body}
<p><small>Times are shown in ${ctx.tz} time.</small></p>
</main>
</body>
</html>`;
}

export function message(notice?: string, error?: string): Html {
  return html`${notice ? html`<p class="notice" role="status">${notice}</p>` : ""}${
    error ? html`<p class="error" role="alert">${error}</p>` : ""
  }`;
}

// ── Login ────────────────────────────────────────────────────────────────────

export function loginPage(ctx: PageContext, data: { next: string; error?: string | undefined }): Html {
  return layout(
    "Sign in",
    ctx,
    html`<h1>Sign in</h1>
${message(undefined, data.error)}
<form method="post" action="/login">
  <input type="hidden" name="next" value="${data.next}">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" required autocomplete="current-password" autofocus>
  <p><button type="submit">Sign in</button></p>
</form>
<p><small>Use the user password, or the AI agent password for a browser AI agent.</small></p>`,
  );
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function phoneText(app: Application): string {
  return app.phone ? `+${app.phone}` : "Not known (WhatsApp gave only a private ID)";
}

/**
 * How applicants are named everywhere outside the untrusted box: "Applicant #12".
 * Text they typed (even the name the bot read from it) never appears in lists,
 * buttons, titles, confirm pages or history.
 */
export function applicantLabel(app: Pick<Application, "id">): string {
  return `Applicant #${app.id}`;
}

export const ACTION_LABELS: Record<DashboardAction, string> = {
  approve: "Approve",
  reject: "Reject",
  reject_blacklist: "Reject and blacklist",
  needs_human: "Needs a human",
};

const CONSEQUENCES: Record<DashboardAction, string> = {
  approve: "This approves the join request in WhatsApp. They will be added to the group.",
  reject: "This rejects the join request in WhatsApp. No message is sent to them. They can request again later.",
  reject_blacklist:
    "This rejects the join request in WhatsApp and adds their phone number and Andrew ID to the blacklist, so future requests are rejected automatically. No message is sent to them.",
  needs_human: "This marks the application for a person to decide, with your reason. Nothing changes in WhatsApp.",
};

// ── Home: counts, tabs, table ────────────────────────────────────────────────

export function homePage(
  ctx: PageContext,
  data: {
    tab: State | "ALL";
    group?: string | undefined;
    groups: { jid: string; name: string }[];
    counts: Record<State, number>;
    applications: Application[];
  },
): Html {
  const groupName = (jid: string) => data.groups.find((g) => g.jid === jid)?.name ?? jid;
  const groupQuery = data.group ? `&group=${encodeURIComponent(data.group)}` : "";
  const total = STATES.reduce((n, s) => n + data.counts[s], 0);
  const tabs: (State | "ALL")[] = [...STATES, "ALL"];
  const label = (t: State | "ALL") => (t === "ALL" ? "All" : STATE_LABELS[t]);
  const count = (t: State | "ALL") => (t === "ALL" ? total : data.counts[t]);
  return layout(
    `${label(data.tab)} applications`,
    ctx,
    html`<h1>Applications</h1>
<div class="scroll"><table>
  <caption>Counts per state</caption>
  <thead><tr>${STATES.map((s) => html`<th scope="col">${STATE_LABELS[s]}</th>`)}</tr></thead>
  <tbody><tr>${STATES.map((s) => html`<td>${data.counts[s]}</td>`)}</tr></tbody>
</table></div>
<nav class="tabs" aria-label="Filter by state">
  <ul>${tabs.map(
    (t) =>
      html`<li><a href="/?tab=${t}${groupQuery}" ${t === data.tab ? html`aria-current="page"` : ""}>${label(t)} (${count(t)})</a></li>`,
  )}</ul>
</nav>
${
  data.groups.length > 1
    ? html`<form method="get" action="/">
  <input type="hidden" name="tab" value="${data.tab}">
  <label for="group">Group</label>
  <select id="group" name="group">
    <option value="">All groups</option>
    ${data.groups.map((g) => html`<option value="${g.jid}" ${g.jid === data.group ? html`selected` : ""}>${g.name}</option>`)}
  </select>
  <button type="submit">Filter</button>
</form>`
    : ""
}
${applicationsTable(ctx, `${label(data.tab)}${data.group ? `, ${groupName(data.group)}` : ""} (${data.applications.length})`, data.applications, groupName)}`,
  );
}

function applicationsTable(ctx: PageContext, caption: string, apps: Application[], groupName: (jid: string) => string): Html {
  if (apps.length === 0) return html`<p>No applications here.</p>`;
  return html`<div class="scroll"><table>
  <caption>${caption}</caption>
  <thead><tr>
    <th scope="col">Applicant</th><th scope="col">Group</th><th scope="col">Phone</th><th scope="col">Requested at</th><th scope="col">State</th>
  </tr></thead>
  <tbody>${apps.map(
    (a) => html`<tr>
    <td><a href="/applications/${a.id}">${applicantLabel(a)}</a></td>
    <td dir="auto">${groupName(a.groupJid)}</td>
    <td>${a.phone ? `+${a.phone}` : "unknown"}</td>
    <td>${formatLocal(a.requestedAt, ctx.tz)}</td>
    <td>${STATE_LABELS[a.state]}${a.state === "NEEDS_HUMAN" && a.humanReason ? html`: <span dir="auto">${a.humanReason}</span>` : ""}</td>
  </tr>`,
  )}</tbody>
</table></div>`;
}

// ── One application ──────────────────────────────────────────────────────────

export function applicationPage(
  ctx: PageContext,
  data: {
    app: Application;
    events: AppEvent[];
    messages: StoredMessage[];
    fields: FormField[];
    edits: FieldEdit[];
    actions: DashboardAction[];
    directoryUrl?: string | undefined;
    notice?: string | undefined;
    error?: string | undefined;
  },
): Html {
  const { app } = data;
  const t = (iso: string | null) => (iso ? formatLocal(iso, ctx.tz) : "not yet");
  const noteRequired = ctx.role === "agent";
  return layout(
    applicantLabel(app),
    ctx,
    html`<h1>${applicantLabel(app)}: ${STATE_LABELS[app.state]}</h1>
${message(data.notice, data.error)}
<h2>Facts from WhatsApp and the bot</h2>
<dl class="fields">
  <dt>State</dt><dd>${STATE_LABELS[app.state]}</dd>
  ${app.humanReason ? html`<dt>Why it needs a human</dt><dd dir="auto">${app.humanReason}</dd>` : ""}
  <dt>Group</dt><dd>${app.groupJid}</dd>
  <dt>Phone</dt><dd>${phoneText(app)}</dd>
  <dt>WhatsApp ID</dt><dd>${app.requesterJid === WIPED ? "(deleted after the retention period)" : app.requesterJid}</dd>
  <dt>Requested at</dt><dd>${t(app.requestedAt)}</dd>
  <dt>Intro sent at</dt><dd>${t(app.introSentAt)}</dd>
  <dt>Reminder sent at</dt><dd>${t(app.reminderSentAt)}</dd>
  <dt>Replied at</dt><dd>${t(app.repliedAt)}</dd>
  <dt>Decided at</dt><dd>${app.decidedAt ? `${t(app.decidedAt)} by ${app.decidedBy ? ACTOR_LABELS[app.decidedBy] : "?"}` : "not yet"}</dd>
  <dt>Note</dt><dd dir="auto">${app.note ?? ""}</dd>
</dl>

<p>${
      data.directoryUrl
        ? html`<a href="${data.directoryUrl}" target="_blank" rel="noopener noreferrer">Look up their Andrew ID in the CMU directory</a>`
        : app.andrewId
          ? "Directory lookup link not configured (DIRECTORY_LOOKUP_URL is blank)."
          : "No Andrew ID to look up."
    }</p>

<section class="untrusted" aria-labelledby="untrusted-heading">
  <h2 id="untrusted-heading">Typed by the applicant (untrusted)</h2>
  <h3>Conversation</h3>
  ${
    data.messages.length === 0
      ? html`<p>(no messages yet)</p>`
      : html`<ol class="thread">${data.messages.map(
          (m) => html`<li class="${m.direction}">
    <span class="meta">${m.direction === "in" ? "Applicant" : "Bot"}, ${formatLocal(m.at, ctx.tz)}</span>
    <pre dir="auto">${m.text}</pre>
  </li>`,
        )}</ol>`
  }
  <h3>Fields read from their messages</h3>
  <form method="post" action="/applications/${app.id}/fields">
    ${data.fields.map((f) => {
      const value = app.answers[f.id];
      const source = app.answerSources[f.id];
      const where =
        value === undefined
          ? "not found in their messages"
          : source?.from === "edit"
            ? `edited by ${ACTOR_LABELS[source.actor]}, ${formatLocal(source.at, ctx.tz)}`
            : "read from their messages";
      return html`<label for="f-${f.id}">${f.label}</label>
    <input id="f-${f.id}" name="f_${f.id}" value="${value ?? ""}" maxlength="200" dir="auto">
    <span class="source">${where}</span>`;
    })}
    <p><button type="submit">Save fields</button></p>
    <p><small>Fix a field if their messages say something the bot didn't read. Their messages themselves can't be changed.</small></p>
  </form>
  ${
    data.edits.length
      ? html`<h3>Field edits</h3>
  <ul>${data.edits.map(
    (e) =>
      html`<li>${formatLocal(e.at, ctx.tz)}, ${ACTOR_LABELS[e.actor]}: ${e.fieldLabel} changed from "<span dir="auto">${e.oldValue ?? ""}</span>" to "<span dir="auto">${e.newValue ?? ""}</span>"</li>`,
  )}</ul>`
      : ""
  }
</section>

${
      data.actions.length > 0
        ? html`<h2>Decide</h2>
<form method="get" action="/applications/${app.id}/confirm">
  <label for="note">Note: what you checked${noteRequired ? " (required)" : " (optional)"}</label>
  <textarea id="note" name="note" maxlength="1000" dir="auto" ${noteRequired ? html`required` : ""}></textarea>
  <p>${data.actions.map((a) => html`<button type="submit" name="action" value="${a}">${ACTION_LABELS[a]}</button>`)}</p>
  <p><small>Each button opens a confirmation page. Nothing happens until you press Confirm there.${
    data.actions.includes("needs_human") ? " For \"Needs a human\", the note is the reason." : ""
  }</small></p>
</form>`
        : html`<p>This application is closed. There is nothing to decide.</p>`
    }

<h2>Add a note</h2>
<form method="post" action="/applications/${app.id}/note">
  <label for="only-note">Note (replaces the current note, and is kept in the history)</label>
  <textarea id="only-note" name="note" maxlength="1000" dir="auto" required></textarea>
  <p><button type="submit">Save note</button></p>
</form>

<h2>History</h2>
<ol>${data.events.map(
      (e) =>
        html`<li>${formatLocal(e.at, ctx.tz)}: <strong>${e.action}</strong> by ${ACTOR_LABELS[e.actor]}${e.detail ? html`: <span dir="auto">${e.detail}</span>` : ""}</li>`,
    )}</ol>`,
  );
}

export function confirmPage(ctx: PageContext, data: { app: Application; action: DashboardAction; note: string }): Html {
  const { app, action } = data;
  const label = `${ACTION_LABELS[action]}: ${applicantLabel(app)}`;
  return layout(
    `Confirm: ${label}`,
    ctx,
    html`<h1>Confirm: ${label}</h1>
<p>${CONSEQUENCES[action]}</p>
<dl class="fields">
  <dt>Applicant</dt><dd>${applicantLabel(app)}, ${STATE_LABELS[app.state]}</dd>
  <dt>Signed in as</dt><dd>${ctx.role === "agent" ? "AI agent" : "User"}</dd>
  <dt>${action === "needs_human" ? "Reason" : "Note"}</dt><dd dir="auto">${data.note || "(none)"}</dd>
</dl>
<form method="post" action="/applications/${app.id}/action">
  <input type="hidden" name="action" value="${action}">
  <input type="hidden" name="note" value="${data.note}">
  <button type="submit">Confirm: ${ACTION_LABELS[action]}</button>
</form>
<p><a href="/applications/${app.id}">Cancel and go back to ${applicantLabel(app)}</a></p>`,
  );
}

// ── Blacklist ────────────────────────────────────────────────────────────────

export function blacklistPage(
  ctx: PageContext,
  data: { entries: BlacklistEntry[]; groups: { jid: string; name: string }[]; notice?: string | undefined; error?: string | undefined },
): Html {
  const canEdit = ctx.role === "user";
  const groupName = (jid: string | null) => (jid ? (data.groups.find((g) => g.jid === jid)?.name ?? jid) : "All groups");
  return layout(
    "Blacklist",
    ctx,
    html`<h1>Blacklist</h1>
${message(data.notice, data.error)}
<p>People on this list are rejected automatically, without a message.</p>
${
      data.entries.length === 0
        ? html`<p>The blacklist is empty.</p>`
        : html`<div class="scroll"><table>
  <caption>Blacklist entries (${data.entries.length})</caption>
  <thead><tr><th scope="col">Kind</th><th scope="col">Value</th><th scope="col">Applies to</th><th scope="col">Reason</th><th scope="col">Added at</th>${canEdit ? html`<th scope="col">Remove</th>` : ""}</tr></thead>
  <tbody>${data.entries.map(
    (e) => html`<tr>
    <td>${e.kind === "phone" ? "Phone" : "Andrew ID"}</td>
    <td>${e.kind === "phone" ? `+${e.value}` : e.value}</td>
    <td dir="auto">${groupName(e.groupJid)}</td>
    <td dir="auto">${e.reason ?? ""}</td>
    <td>${formatLocal(e.createdAt, ctx.tz)}</td>
    ${canEdit ? html`<td><a href="/blacklist/${e.id}/confirm-remove">Remove ${e.kind === "phone" ? "phone" : "Andrew ID"} ${e.value}</a></td>` : ""}
  </tr>`,
  )}</tbody>
</table></div>`
    }
${
      canEdit
        ? html`<h2>Add to the blacklist</h2>
<form method="post" action="/blacklist">
  <label for="kind">Kind</label>
  <select id="kind" name="kind" required>
    <option value="phone">Phone number</option>
    <option value="andrew_id">Andrew ID</option>
  </select>
  <label for="value">Value (phone with country code, or Andrew ID)</label>
  <input id="value" name="value" required maxlength="100">
  <label for="bl-group">Applies to</label>
  <select id="bl-group" name="group">
    <option value="">All groups</option>
    ${data.groups.map((g) => html`<option value="${g.jid}">${g.name} only</option>`)}
  </select>
  <label for="reason">Reason</label>
  <input id="reason" name="reason" maxlength="300" dir="auto">
  <p><button type="submit">Add to blacklist</button></p>
</form>`
        : html`<p><small>Only the user can change the blacklist.</small></p>`
    }`,
  );
}

export function blacklistConfirmRemovePage(ctx: PageContext, entry: BlacklistEntry): Html {
  const what = `${entry.kind === "phone" ? "phone" : "Andrew ID"} ${entry.value}`;
  return layout(
    `Confirm: remove ${what}`,
    ctx,
    html`<h1>Confirm: remove ${what} from the blacklist</h1>
<p>Their future join requests will be screened normally again.</p>
<form method="post" action="/blacklist/${entry.id}/remove">
  <p><button type="submit">Confirm: remove ${what} from the blacklist</button></p>
</form>
<p><a href="/blacklist">Cancel and go back to the blacklist</a></p>`,
  );
}

export function errorPage(ctx: PageContext, title: string, text: string, back?: { href: string; label: string }): Html {
  return layout(
    title,
    ctx,
    html`<h1>${title}</h1>
<p class="error" role="alert">${text}</p>
${back ? html`<p><a href="${back.href}">${back.label}</a></p>` : ""}`,
  );
}
