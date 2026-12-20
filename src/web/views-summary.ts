// The Summary page: numbers per group. Counts only, never applicant text.
import { html } from "hono/html";
import { aboutHours, percent, PERIODS, type Counts, type GroupSummary, type Period } from "../core/summary.ts";
import { formatLocal } from "../core/time.ts";
import { layout, type PageContext } from "./views.ts";

type Html = ReturnType<typeof html>;

export interface SummaryGroup extends GroupSummary {
  label: string;
  /** Screened now (switched on in Settings). */
  screened: boolean;
}

export interface SummaryData {
  period: Period;
  total: Counts;
  groups: SummaryGroup[];
  /** Entries on the blacklist, and how many times one of them asked to join (and was turned away). */
  blacklist: { entries: number; hits: number; lastHitAt: string | null };
}

function tile(value: number | string, label: string, tone = "", extra?: string): Html {
  return html`<div class="stat ${tone}"><span class="num">${value}</span><span class="what">${label}${extra ? html` <span class="extra">(${extra})</span>` : ""}</span></div>`;
}

function countsBlock(ctx: PageContext, c: Counts): Html {
  if (c.requests === 0) return html`<p class="hint">No join requests in this period.</p>`;
  const decided = c.approved + c.rejected;
  const rate = percent(c.approved, decided);
  const added = c.rejectedBlacklisted - c.rejectedAutoBlacklist;
  return html`<div class="stats">
  ${tile(c.requests, "Requests")}
  ${tile(c.approved, "Approved", "good")}
  ${tile(c.rejected, "Rejected", "bad", `${c.rejectedBlacklisted} blacklisted`)}
  ${tile(c.timedOut, "Timed out")}
  ${tile(c.withdrawn, "Withdrawn")}
  ${tile(c.open, "Still open", "open")}
</div>
<ul class="facts">
  ${rate !== undefined ? html`<li><strong>${rate}%</strong> of the ones decided were approved (${c.approved} of ${decided}).</li>` : ""}
  ${
    c.rejected > 0
      ? html`<li>Of the ${c.rejected} rejected, <strong>${c.rejectedBlacklisted}</strong> ${c.rejectedBlacklisted === 1 ? "was" : "were"} blacklisted: ${c.rejectedAutoBlacklist} already on the blacklist when they asked, ${added} added when they were rejected.</li>`
      : ""
  }
  ${c.approved > 0 ? html`<li>Approved by you ${c.approvedBy.user}, by the AI agent ${c.approvedBy.agent}, inside WhatsApp ${c.approvedBy.whatsapp}.</li>` : ""}
  ${decided > 0 ? html`<li>Usual time from asking to a decision: ${aboutHours(c.medianHoursToDecision)}.</li>` : ""}
</ul>`;
}

export function summaryPage(ctx: PageContext, d: SummaryData): Html {
  const bl = d.blacklist;
  // With one group, its own name instead of "All groups" (the numbers are the same).
  const only = d.groups.length === 1 ? d.groups[0] : undefined;
  return layout(
    "Summary",
    ctx,
    html`<h1>Summary</h1>
<nav class="tabs" aria-label="Period">
  <ul>${(Object.keys(PERIODS) as Period[]).map(
    (p) => html`<li><a href="/summary${p === "all" ? "" : `?period=${p}`}" ${p === d.period ? html`aria-current="page"` : ""}>${PERIODS[p].label}</a></li>`,
  )}</ul>
</nav>
<section class="card">
<h2>${only ? html`<span dir="auto">${only.label}</span> ${only.screened ? "" : html`<span class="pill closed">Not screened now</span>`}` : "All groups"}</h2>
${countsBlock(ctx, d.total)}
</section>
${d.groups.length > 1
  ? d.groups.map(
      (g) => html`<section class="card">
<h2><span dir="auto">${g.label}</span> ${g.screened ? "" : html`<span class="pill closed">Not screened now</span>`}</h2>
${countsBlock(ctx, g)}
</section>`,
    )
  : ""}
<section class="card">
<h2>Blacklist</h2>
<div class="stats">
  ${tile(bl.entries, "On the blacklist")}
  ${tile(bl.hits, "Times they tried to join", "bad")}
</div>
<p class="hint">${bl.lastHitAt ? `The last one tried on ${formatLocal(bl.lastHitAt, ctx.tz)}.` : "Nobody on it has tried to join yet."} Each try was rejected without a message. All-time numbers.</p>
</section>
<p class="hint">Requests are counted by when they were made. "Rejected" includes the blacklist; "Timed out" means no reply in time. Old applications keep counting after their details are deleted.</p>`,
  );
}
