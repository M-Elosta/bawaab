// When to remind and when to expire. Pure: no I/O.
import type { Application } from "../db/queries.ts";

const HOUR = 3_600_000;

/** Hours since the bot's first message (the opener, or the intro before openers existed). */
function hoursSinceIntro(app: Application, now: Date): number | undefined {
  const first = app.openerSentAt ?? app.introSentAt;
  if (!first) return undefined; // nothing sent yet: the clock hasn't started
  return (now.getTime() - new Date(first).getTime()) / HOUR;
}

/**
 * They wrote, got the intro with the form, and haven't written since, for
 * `deadlineHours`: a person decides (they engaged, so no silent reject).
 */
export function isFormUnanswered(app: Application, lastMessageAt: string | undefined, now: Date, deadlineHours: number): boolean {
  if (app.state !== "WAITING_REPLY" || app.repliedAt === null || !app.introSentAt) return false;
  const sent = new Date(app.introSentAt).getTime();
  if (lastMessageAt && new Date(lastMessageAt).getTime() >= sent) return false;
  return (now.getTime() - sent) / HOUR >= deadlineHours;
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

/** WAITING_REPLY, never wrote, opener (or old intro) sent at least `deadlineHours` ago. NEEDS_REVIEW and NEEDS_HUMAN never expire. */
export function isExpired(app: Application, now: Date, deadlineHours: number): boolean {
  const h = hoursSinceIntro(app, now);
  // Someone who replied is never expired: their quiet period will move them to review.
  return app.state === "WAITING_REPLY" && app.repliedAt === null && h !== undefined && h >= deadlineHours;
}
