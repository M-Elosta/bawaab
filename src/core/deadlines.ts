// When to remind and when to expire. Pure: no I/O.
import type { Application } from "../db/queries.ts";

const HOUR = 3_600_000;

function hoursSinceIntro(app: Application, now: Date): number | undefined {
  if (!app.introSentAt) return undefined; // intro not sent yet: the clock hasn't started
  return (now.getTime() - new Date(app.introSentAt).getTime()) / HOUR;
}

/** WAITING_REPLY, intro sent at least `afterHours` ago, no reminder yet. */
export function isReminderDue(app: Application, now: Date, afterHours: number): boolean {
  const h = hoursSinceIntro(app, now);
  return app.state === "WAITING_REPLY" && app.reminderSentAt === null && h !== undefined && h >= afterHours;
}

/** WAITING_REPLY, intro sent at least `deadlineHours` ago. NEEDS_REVIEW and NEEDS_HUMAN never expire. */
export function isExpired(app: Application, now: Date, deadlineHours: number): boolean {
  const h = hoursSinceIntro(app, now);
  return app.state === "WAITING_REPLY" && h !== undefined && h >= deadlineHours;
}
