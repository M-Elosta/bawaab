// The admin's daily summary. Messages to applicants are per group: their defaults are in
// core/texts.ts and each group's wording is edited in the dashboard (Settings).
// Rule: no exclamation marks.

export interface SummaryCounts {
  newCount: number;
  needReview: number;
  needHuman: number;
  expired: number;
  waitingForCap: number;
  failedMessages: number;
}

/** Daily summary for the admin, e.g. "Bawwab: 3 new, 2 need review, 1 flagged, 1 expired. https://..." */
export function summaryMessage(c: SummaryCounts, dashboardUrl: string): string {
  let text = `Bawwab: ${c.newCount} new, ${c.needReview} need review, ${c.needHuman} need a human, ${c.expired} expired.`;
  if (c.waitingForCap > 0) text += ` ${c.waitingForCap} message(s) waiting because the daily sending limit was reached.`;
  if (c.failedMessages > 0) text += ` ${c.failedMessages} message(s) failed to send.`;
  return `${text} ${dashboardUrl}`;
}
