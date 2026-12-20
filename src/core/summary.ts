// The Summary page: how many people asked to join each group, and how each
// request ended. Counts only, never anything an applicant typed. Pure: no I/O.
import type { Application } from "../db/queries.ts";
import { isOpen } from "./states.ts";
import type { Ending } from "./outcome.ts";

export interface Counts {
  /** Join requests in the period. */
  requests: number;
  approved: number;
  /** Approved by you / the AI agent / an admin inside WhatsApp. */
  approvedBy: { user: number; agent: number; whatsapp: number };
  /** Rejected, for any reason, blacklist included. */
  rejected: number;
  /** Of the rejected: rejected because of the blacklist, or rejected and added to it. */
  rejectedBlacklisted: number;
  /** Of the rejected: on the blacklist already, so the bot rejected them by itself. */
  rejectedAutoBlacklist: number;
  /** No reply in time, so the bot rejected them. */
  timedOut: number;
  /** Withdrawn by the applicant, or handled inside WhatsApp. */
  withdrawn: number;
  /** Still waiting for a reply or a decision. */
  open: number;
  /** Middle time from asking to a decision (approved or rejected), in hours. Undefined with no decisions. */
  medianHoursToDecision: number | undefined;
}

export interface GroupSummary extends Counts {
  jid: string;
}

export type Period = "all" | "30d" | "7d";
export const PERIODS: Record<Period, { label: string; days?: number }> = {
  all: { label: "All time" },
  "30d": { label: "Last 30 days", days: 30 },
  "7d": { label: "Last 7 days", days: 7 },
};

export function isPeriod(v: unknown): v is Period {
  return typeof v === "string" && Object.hasOwn(PERIODS, v);
}

/** The start of the period (ISO), or undefined for all time. Requests are counted by when they were made. */
export function periodStart(period: Period, now: Date): string | undefined {
  const days = PERIODS[period].days;
  return days ? new Date(now.getTime() - days * 86_400_000).toISOString() : undefined;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

type App = Pick<Application, "groupJid" | "state" | "decidedBy" | "requestedAt" | "decidedAt">;

/** Counts for a list of applications. `ending` says how each closed one ended (from its history). */
export function countApplications(apps: readonly { app: App; ending: Ending | undefined }[]): Counts {
  const c: Counts = {
    requests: apps.length,
    approved: 0,
    approvedBy: { user: 0, agent: 0, whatsapp: 0 },
    rejected: 0,
    rejectedBlacklisted: 0,
    rejectedAutoBlacklist: 0,
    timedOut: 0,
    withdrawn: 0,
    open: 0,
    medianHoursToDecision: undefined,
  };
  const hours: number[] = [];
  for (const { app, ending } of apps) {
    if (isOpen(app.state)) {
      c.open++;
      continue;
    }
    const decided = app.state === "APPROVED" || app.state === "REJECTED";
    if (decided && app.decidedAt) hours.push((Date.parse(app.decidedAt) - Date.parse(app.requestedAt)) / 3_600_000);
    switch (app.state) {
      case "APPROVED":
        c.approved++;
        if (app.decidedBy === "user" || app.decidedBy === "agent" || app.decidedBy === "whatsapp") c.approvedBy[app.decidedBy]++;
        break;
      case "REJECTED":
        c.rejected++;
        if (ending?.blacklist) c.rejectedBlacklisted++;
        if (ending?.blacklist && ending.auto) c.rejectedAutoBlacklist++;
        break;
      case "EXPIRED":
        c.timedOut++;
        break;
      case "CANCELLED":
        c.withdrawn++;
        break;
    }
  }
  c.medianHoursToDecision = median(hours);
  return c;
}

/** One summary per group (busiest first), plus the total over all groups. */
export function summarize(apps: readonly { app: App; ending: Ending | undefined }[]): { total: Counts; groups: GroupSummary[] } {
  const byGroup = new Map<string, { app: App; ending: Ending | undefined }[]>();
  for (const a of apps) byGroup.set(a.app.groupJid, [...(byGroup.get(a.app.groupJid) ?? []), a]);
  const groups = [...byGroup.entries()].map(([jid, list]) => ({ jid, ...countApplications(list) })).sort((a, b) => b.requests - a.requests || a.jid.localeCompare(b.jid));
  return { total: countApplications(apps), groups };
}

/** Whole percent of a part, or undefined when there is nothing to divide by. */
export function percent(part: number, whole: number): number | undefined {
  return whole > 0 ? Math.round((part / whole) * 100) : undefined;
}

/** "about 3 hours", "about 2 days". */
export function aboutHours(hours: number | undefined): string {
  if (hours === undefined) return "no decisions yet";
  if (hours < 1) return "under an hour";
  if (hours < 48) return `about ${Math.round(hours)} hour${Math.round(hours) === 1 ? "" : "s"}`;
  return `about ${Math.round(hours / 24)} days`;
}
