// When to remind and when to expire. Pure: no I/O.
import type { Application } from "../db/queries.ts";

const HOUR = 3_600_000;

/** A time when "Reply to messages and requests" was off (ms); `to` undefined: still off. */
export interface OffPeriod {
  from: number;
  to?: number | undefined;
}

/** How much of the time from `since` to `now` the replies were switched off (ms): the deadline clock stops then. */
export function offMsBetween(periods: readonly OffPeriod[], since: number, now: number): number {
  let total = 0;
  for (const p of periods) {
    const start = Math.max(p.from, since);
    const end = Math.min(p.to ?? now, now);
    if (end > start) total += end - start;
  }
  return total;
}

/** Hours since the bot's first message (the opener, or the intro before openers existed). */
function hoursSinceIntro(app: Application, now: Date, off: readonly OffPeriod[] = []): number | undefined {
  const first = app.openerSentAt ?? app.introSentAt;
  if (!first) return undefined; // nothing sent yet: the clock hasn't started
  const since = new Date(first).getTime();
  return (now.getTime() - since - offMsBetween(off, since, now.getTime())) / HOUR;
}

/**
 * They wrote, got the intro with the form, and haven't written since, for
 * `deadlineHours`: a person decides (they engaged, so no silent reject).
 */
export function isFormUnanswered(
  app: Application,
  lastMessageAt: string | undefined,
  now: Date,
  deadlineHours: number,
  off: readonly OffPeriod[] = [],
): boolean {
  if (app.state !== "WAITING_REPLY" || app.repliedAt === null || !app.introSentAt) return false;
  const sent = new Date(app.introSentAt).getTime();
  if (lastMessageAt && new Date(lastMessageAt).getTime() >= sent) return false;
  return (now.getTime() - sent - offMsBetween(off, sent, now.getTime())) / HOUR >= deadlineHours;
}

/**
 * WAITING_REPLY, still owing a reminder (fewer than `count` sent), and the next one is due:
 * reminder k (1, 2, 3) is due `k * afterHours` after the intro. Someone who already
 * wrote (and is in their quiet period) gets no reminder.
 */
export function isReminderDue(app: Application, now: Date, afterHours: number, count = 1): boolean {
  const h = hoursSinceIntro(app, now);
  const next = app.reminderCount + 1;
  return app.state === "WAITING_REPLY" && app.repliedAt === null && next <= count && h !== undefined && h >= next * afterHours;
}

/**
 * WAITING_REPLY, never wrote, opener (or old intro) sent at least `deadlineHours` ago,
 * not counting time when replies were switched off. NEEDS_REVIEW and NEEDS_HUMAN never expire.
 */
/**
 * Hours left before a request waiting for a reply is closed (negative when past), or
 * undefined when nothing has gone to them yet (the clock hasn't started). Time while
 * replies were switched off doesn't count.
 */
export function hoursUntilExpiry(app: Application, now: Date, deadlineHours: number, off: readonly OffPeriod[] = []): number | undefined {
  const h = hoursSinceIntro(app, now, off);
  return h === undefined ? undefined : deadlineHours - h;
}

export function isExpired(app: Application, now: Date, deadlineHours: number, off: readonly OffPeriod[] = []): boolean {
  const h = hoursSinceIntro(app, now, off);
  // Someone who replied is never expired: their quiet period will move them to review.
  return app.state === "WAITING_REPLY" && app.repliedAt === null && h !== undefined && h >= deadlineHours;
}
