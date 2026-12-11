// HTML for the dashboard. Plain server-rendered pages, no JavaScript.
//
// SAFETY: every value goes through Hono's `html` template, which escapes it.
// Never use `raw()` on anything that came from an applicant.
import { html } from "hono/html";
import type { BlacklistEntry } from "../core/blacklist.ts";
import { STATE_LABELS, STATES, type DashboardAction, type State } from "../core/states.ts";
import { formatLocal } from "../core/time.ts";
import { WIPED, type AppEvent, type Application } from "../db/queries.ts";

type Html = ReturnType<typeof html>;

export interface PageContext {
  tz: string;
  whatsappConnected: boolean;
}

const CSS = `
body { font-family: system-ui, sans-serif; margin: 0; color: #1a1a1a; background: #fafafa; line-height: 1.45; }
header { background: #0d3b2e; color: #fff; padding: .6rem 1rem; display: flex; gap: 1.5rem; align-items: center; flex-wrap: wrap; }
header a { color: #fff; }
header .status { margin-left: auto; font-size: .9rem; }
main { padding: 1rem; max-width: 70rem; }
table { border-collapse: collapse; width: 100%; background: #fff; }
th, td { border: 1px solid #ccc; padding: .35rem .5rem; text-align: left; vertical-align: top; }
th { background: #eee; }
caption { text-align: left; font-weight: bold; padding: .4rem 0; }
nav.tabs ul { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: .4rem; }
nav.tabs a { display: inline-block; padding: .3rem .6rem; border: 1px solid #999; border-radius: .3rem; text-decoration: none; color: #1a1a1a; background: #fff; }
nav.tabs a[aria-current="page"] { background: #0d3b2e; color: #fff; }
.untrusted { border: 2px dashed #b00020; padding: .5rem; background: #fff5f5; }
.untrusted h2 { margin-top: 0; font-size: 1rem; color: #b00020; }
.untrusted pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; font-family: inherit; }
.notice { padding: .6rem; border-left: 4px solid #0d3b2e; background: #e8f3ef; }
.error { padding: .6rem; border-left: 4px solid #b00020; background: #fdecee; }
.warning { padding: .6rem; border-left: 4px solid #b26a00; background: #fff4e0; }
.qr svg { width: 280px; height: 280px; background: #fff; }
.code { font-size: 2rem; font-family: ui-monospace, monospace; letter-spacing: .15em; }
form.actions button, form button { font-size: 1rem; padding: .4rem .8rem; margin: .2rem .4rem .2rem 0; cursor: pointer; }
label { display: block; font-weight: bold; margin-top: .6rem; }
textarea { width: 100%; max-width: 40rem; min-height: 4rem; }
dl.fields { display: grid; grid-template-columns: max-content 1fr; gap: .2rem 1rem; }
dl.fields dt { font-weight: bold; }
dl.fields dd { margin: 0; }
`;

export function layout(title: string, ctx: PageContext, body: Html, opts: { refreshSeconds?: number } = {}): Html {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${opts.refreshSeconds ? html`<meta http-equiv="refresh" content="${opts.refreshSeconds}">` : ""}
<title>${title} · Bawwab</title>
<style>${CSS}</style>
</head>
<body>
<header>
  <strong>Bawwab</strong>
  <a href="/">Applications</a>
  <a href="/blacklist">Blacklist</a>
  <a href="/status">Status</a>
  <a class="status" href="/status">WhatsApp: ${ctx.whatsappConnected ? "connected" : "NOT connected"}</a>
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

function phoneText(app: Application): string {
  return app.phone ? `+${app.phone}` : "Not known (WhatsApp gave only a private ID)";
}

/** "Ahmed Ali (aali)", or "application #12" when we don't have the details. */
export function who(app: Application): string {
  if (app.name && app.andrewId) return `${app.name} (${app.andrewId})`;
  if (app.name) return app.name;
  if (app.andrewId) return `(${app.andrewId})`;
  return `application #${app.id}`;
}

export function actionLabel(action: DashboardAction, app: Application): string {
  switch (action) {
    case "approve":
      return `Approve ${who(app)}`;
    case "reject":
      return `Reject ${who(app)}`;
    case "reject_blacklist":
      return `Reject and blacklist ${who(app)}`;
    case "flag":
      return `Flag ${who(app)} for Mo`;
  }
}

const CONSEQUENCES: Record<DashboardAction, string> = {
  approve: "This approves the join request in WhatsApp. They will be added to the group.",
  reject: "This rejects the join request in WhatsApp. No message is sent to them. They can request again later.",
  reject_blacklist:
    "This rejects the join request in WhatsApp and adds their phone number and Andrew ID to the blacklist, so future requests are rejected automatically. No message is sent to them.",
  flag: "This marks the application for Mo to decide. Nothing changes in WhatsApp.",
};

// ── Home: counts, tabs, table ────────────────────────────────────────────────

export function homePage(
  ctx: PageContext,
  data: { tab: State | "ALL"; counts: Record<State, number>; applications: Application[] },
): Html {
  const total = STATES.reduce((n, s) => n + data.counts[s], 0);
  const tabs: (State | "ALL")[] = [...STATES, "ALL"];
  const label = (t: State | "ALL") => (t === "ALL" ? "All" : STATE_LABELS[t]);
  const count = (t: State | "ALL") => (t === "ALL" ? total : data.counts[t]);
  return layout(
    `${label(data.tab)} applications`,
    ctx,
    html`<h1>Applications</h1>
<table>
  <caption>Counts per state</caption>
  <thead><tr>${STATES.map((s) => html`<th scope="col">${STATE_LABELS[s]}</th>`)}</tr></thead>
  <tbody><tr>${STATES.map((s) => html`<td>${data.counts[s]}</td>`)}</tr></tbody>
</table>
<nav class="tabs" aria-label="Filter by state">
  <ul>${tabs.map(
    (t) =>
      html`<li><a href="/?tab=${t}" ${t === data.tab ? html`aria-current="page"` : ""}>${label(t)} (${count(t)})</a></li>`,
  )}</ul>
</nav>
${applicationsTable(ctx, `${label(data.tab)} (${data.applications.length})`, data.applications)}`,
  );
}

function applicationsTable(ctx: PageContext, caption: string, apps: Application[]): Html {
  if (apps.length === 0) return html`<p>No applications here.</p>`;
  return html`<table>
  <caption>${caption}</caption>
  <thead><tr>
    <th scope="col">ID</th><th scope="col">Name (typed by applicant, untrusted)</th><th scope="col">Andrew ID</th><th scope="col">Grad year</th>
    <th scope="col">Phone</th><th scope="col">Requested at</th><th scope="col">State</th>
  </tr></thead>
  <tbody>${apps.map(
    (a) => html`<tr>
    <td><a href="/applications/${a.id}">#${a.id}</a></td>
    <td><a href="/applications/${a.id}">${a.name ?? "(no name yet)"}</a></td>
    <td>${a.andrewId ?? ""}</td>
    <td>${a.gradYear ?? ""}</td>
    <td>${a.phone ? `+${a.phone}` : "unknown"}</td>
    <td>${formatLocal(a.requestedAt, ctx.tz)}</td>
    <td>${STATE_LABELS[a.state]}</td>
  </tr>`,
  )}</tbody>
</table>`;
}

// ── One application ──────────────────────────────────────────────────────────

export function applicationPage(
  ctx: PageContext,
  data: {
    app: Application;
    events: AppEvent[];
    actions: DashboardAction[];
    directoryUrl?: string | undefined;
    notice?: string | undefined;
    error?: string | undefined;
  },
): Html {
  const { app } = data;
  const t = (iso: string | null) => (iso ? formatLocal(iso, ctx.tz) : "not yet");
  return layout(
    `Application #${app.id}`,
    ctx,
    html`<h1>Application #${app.id}: ${STATE_LABELS[app.state]}</h1>
${message(data.notice, data.error)}
<dl class="fields">
  <dt>State</dt><dd>${STATE_LABELS[app.state]}</dd>
  <dt>Name (typed by applicant, untrusted)</dt><dd>${app.name ?? "(not given)"}</dd>
  <dt>Andrew ID</dt><dd>${app.andrewId ?? "(not given)"}</dd>
  <dt>Graduation year</dt><dd>${app.gradYear ?? "(not given)"}</dd>
  <dt>Phone</dt><dd>${phoneText(app)}</dd>
  <dt>WhatsApp ID</dt><dd>${app.requesterJid === WIPED ? "(deleted after the retention period)" : app.requesterJid}</dd>
  <dt>Requested at</dt><dd>${t(app.requestedAt)}</dd>
  <dt>Intro sent at</dt><dd>${t(app.introSentAt)}</dd>
  <dt>Reminder sent at</dt><dd>${t(app.reminderSentAt)}</dd>
  <dt>Replied at</dt><dd>${t(app.repliedAt)}</dd>
  <dt>Re-asks sent</dt><dd>${app.reaskCount}</dd>
  <dt>Decided at</dt><dd>${app.decidedAt ? `${t(app.decidedAt)} by ${app.decidedBy ?? "?"}` : "not yet"}</dd>
  <dt>Note</dt><dd>${app.note ?? ""}</dd>
</dl>

<p>${
      data.directoryUrl
        ? html`<a href="${data.directoryUrl}" target="_blank" rel="noopener noreferrer">Look up ${app.andrewId ?? ""} in the CMU directory</a>`
        : app.andrewId
          ? "Directory lookup link not configured (DIRECTORY_LOOKUP_URL is blank)."
          : "No Andrew ID to look up."
    }</p>

<section class="untrusted" aria-labelledby="untrusted-heading">
  <h2 id="untrusted-heading">Applicant's message (untrusted)</h2>
  <pre>${app.rawReply ?? "(no message yet)"}</pre>
</section>

${
      data.actions.length > 0
        ? html`<h2>Decide</h2>
<form class="actions" method="get" action="/applications/${app.id}/confirm">
  <label for="actor">Acting as</label>
  <select id="actor" name="actor" required>
    <option value="">Choose who you are</option>
    <option value="mo">Mo</option>
    <option value="claude">Claude</option>
  </select>
  <label for="note">Note (what you checked)</label>
  <textarea id="note" name="note" maxlength="1000"></textarea>
  <p>${data.actions.map((a) => html`<button type="submit" name="action" value="${a}">${actionLabel(a, app)}</button>`)}</p>
  <p><small>Each button opens a confirmation page. Nothing happens until you press Confirm there.</small></p>
</form>`
        : html`<p>This application is closed. There is nothing to decide.</p>`
    }

<h2>History</h2>
<ol>${data.events.map(
      (e) => html`<li>${formatLocal(e.at, ctx.tz)}: <strong>${e.action}</strong> by ${e.actor}${e.detail ? html`: ${e.detail}` : ""}</li>`,
    )}</ol>`,
  );
}

export function confirmPage(
  ctx: PageContext,
  data: { app: Application; action: DashboardAction; actor: "mo" | "claude"; note: string },
): Html {
  const { app, action } = data;
  const label = actionLabel(action, app);
  return layout(
    `Confirm: ${label}`,
    ctx,
    html`<h1>Confirm: ${label}</h1>
<p>${CONSEQUENCES[action]}</p>
<dl class="fields">
  <dt>Application</dt><dd>#${app.id}, ${STATE_LABELS[app.state]}</dd>
  <dt>Acting as</dt><dd>${data.actor === "mo" ? "Mo" : "Claude"}</dd>
  <dt>Note</dt><dd>${data.note || "(none)"}</dd>
</dl>
<form method="post" action="/applications/${app.id}/action">
  <input type="hidden" name="action" value="${action}">
  <input type="hidden" name="actor" value="${data.actor}">
  <input type="hidden" name="note" value="${data.note}">
  <button type="submit">Confirm: ${label}</button>
</form>
<p><a href="/applications/${app.id}">Cancel and go back to application #${app.id}</a></p>`,
  );
}

// ── Blacklist ────────────────────────────────────────────────────────────────

export function blacklistPage(ctx: PageContext, data: { entries: BlacklistEntry[]; notice?: string | undefined; error?: string | undefined }): Html {
  return layout(
    "Blacklist",
    ctx,
    html`<h1>Blacklist</h1>
${message(data.notice, data.error)}
<p>People on this list are rejected automatically, without a message.</p>
${
      data.entries.length === 0
        ? html`<p>The blacklist is empty.</p>`
        : html`<table>
  <caption>Blacklist entries (${data.entries.length})</caption>
  <thead><tr><th scope="col">Kind</th><th scope="col">Value</th><th scope="col">Reason</th><th scope="col">Added at</th><th scope="col">Remove</th></tr></thead>
  <tbody>${data.entries.map(
    (e) => html`<tr>
    <td>${e.kind === "phone" ? "Phone" : "Andrew ID"}</td>
    <td>${e.kind === "phone" ? `+${e.value}` : e.value}</td>
    <td>${e.reason ?? ""}</td>
    <td>${formatLocal(e.createdAt, ctx.tz)}</td>
    <td><a href="/blacklist/${e.id}/confirm-remove">Remove ${e.kind === "phone" ? "phone" : "Andrew ID"} ${e.value}</a></td>
  </tr>`,
  )}</tbody>
</table>`
    }
<h2>Add to the blacklist</h2>
<form method="post" action="/blacklist">
  <label for="kind">Kind</label>
  <select id="kind" name="kind" required>
    <option value="phone">Phone number</option>
    <option value="andrew_id">Andrew ID</option>
  </select>
  <label for="value">Value (phone with country code, or Andrew ID)</label>
  <input id="value" name="value" required maxlength="100">
  <label for="reason">Reason</label>
  <input id="reason" name="reason" maxlength="300">
  <label for="bl-actor">Acting as</label>
  <select id="bl-actor" name="actor" required>
    <option value="">Choose who you are</option>
    <option value="mo">Mo</option>
    <option value="claude">Claude</option>
  </select>
  <p><button type="submit">Add to blacklist</button></p>
</form>`,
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
  <label for="rm-actor">Acting as</label>
  <select id="rm-actor" name="actor" required>
    <option value="">Choose who you are</option>
    <option value="mo">Mo</option>
    <option value="claude">Claude</option>
  </select>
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
