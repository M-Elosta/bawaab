// HTML for export and import (user only). Every value is escaped by Hono's `html` template.
import { html } from "hono/html";
import type { ImportedBlacklistEntry, ImportedGroup } from "../core/importing.ts";
import { layout, message, type PageContext } from "./views.ts";
import { settingsTabs } from "./views-admin.ts";

type Html = ReturnType<typeof html>;

export function exportPage(ctx: PageContext, d: { notice?: string | undefined; error?: string | undefined } = {}): Html {
  return layout(
    "Export and import",
    ctx,
    html`<h1>Settings: Export and import</h1>
${settingsTabs("data")}
${message(d.notice, d.error)}
<p>Use these to move Bawwab to a new server: export here, import on the new one.</p>
<section class="card">
<h2>Export</h2>
<ul>
  <li><a href="/export/blacklist.csv">Blacklist as CSV</a> (opens in a spreadsheet)</li>
  <li><a href="/export/blacklist.json">Blacklist as JSON</a></li>
  <li><a href="/export/settings.json">Settings as JSON</a>: groups, their messages and form fields, timing, the AI agent setting</li>
  <li><a href="/export/decisions">Decisions as CSV</a> (contains personal data, see the next page)</li>
</ul>
<p class="hint">Applications and conversations are not part of a normal export. The WhatsApp login is never exported: link the new server with a fresh QR code.</p>
</section>
<section class="card">
<h2 id="import">Import</h2>
<form method="post" action="/import" enctype="multipart/form-data">
  <label for="file">A blacklist (CSV or JSON) or settings (JSON) file exported from Bawwab</label>
  <input id="file" name="file" type="file" accept=".csv,.json,text/csv,application/json" required>
  <p><button type="submit">Upload and preview</button></p>
  <p class="hint">Nothing changes until you confirm on the next page.</p>
</form>
</section>`,
  );
}

export function decisionsWarningPage(ctx: PageContext): Html {
  return layout(
    "Export decisions",
    ctx,
    html`<h1>Export decisions</h1>
<p class="warning" role="alert">This file holds personal data: applicants' names, IDs, graduation years and phone numbers, with each decision. It does not include their messages. Store it privately and delete it when you no longer need it.</p>
<form method="post" action="/export/decisions.csv"><button type="submit" class="primary">Download the decisions CSV</button></form>
<p><a href="/export">Back</a></p>`,
  );
}

export function importPreviewPage(
  ctx: PageContext,
  d:
    | { id: number; kind: "blacklist"; fresh: ImportedBlacklistEntry[]; duplicates: number; skipped: string[] }
    | { id: number; kind: "settings"; added: ImportedGroup[]; updated: ImportedGroup[]; timing: boolean; agent: boolean | undefined; skipped: string[] },
): Html {
  const nothing = d.kind === "blacklist" ? d.fresh.length === 0 : d.added.length + d.updated.length === 0 && !d.timing && d.agent === undefined;
  return layout(
    "Import preview",
    ctx,
    html`<h1>Import preview</h1>
${
  d.kind === "blacklist"
    ? html`<p>${d.fresh.length} new blacklist entr${d.fresh.length === 1 ? "y" : "ies"} will be added. ${d.duplicates} already on the blacklist will be skipped.</p>
${
  d.fresh.length
    ? html`<div class="scroll"><table><caption>New entries</caption>
  <thead><tr><th scope="col">Kind</th><th scope="col">Value</th><th scope="col">Applies to</th><th scope="col">Reason</th></tr></thead>
  <tbody>${d.fresh.map(
    (e) => html`<tr><td>${e.kind === "phone" ? "Phone" : "ID"}</td><td>${e.kind === "phone" ? `+${e.value}` : e.value}</td><td>${e.groupJid ?? "All groups"}</td><td dir="auto">${e.reason ?? ""}</td></tr>`,
  )}</tbody></table></div>`
    : ""
}`
    : html`<ul>
  <li>${d.added.length} new group(s)${d.added.length ? html`: ${d.added.map((g, i) => html`${i ? ", " : ""}<span dir="auto">${g.name}</span>`)}` : ""}</li>
  <li>${d.updated.length} group(s) updated (their name, messages, form and on/off replaced)${d.updated.length ? html`: ${d.updated.map((g, i) => html`${i ? ", " : ""}<span dir="auto">${g.name}</span>`)}` : ""}</li>
  <li>Timing: ${d.timing ? "replaced" : "unchanged"}</li>
  <li>AI agent may reject: ${d.agent === undefined ? "unchanged" : d.agent ? "yes" : "no"}</li>
</ul>`
}
${d.skipped.length ? html`<h2>Skipped (not valid)</h2><ul>${d.skipped.map((s) => html`<li>${s}</li>`)}</ul>` : ""}
${
  nothing
    ? html`<p>There is nothing to import.</p>`
    : html`<form method="post" action="/import/${d.id}/apply"><p><button type="submit">Confirm: import</button></p></form>`
}
<p><a href="/export">Cancel and go back</a></p>`,
  );
}
