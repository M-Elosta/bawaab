// Every message the bot sends. Edit the wording here.
// Rules: no exclamation marks. {GROUP_NAME} comes from .env.

export function introMessage(groupName: string, form: string): string {
  return `Assalamu alaikum,
Thank you for your interest in joining ${groupName}.

To confirm you're a CMU student, please copy this message, fill it in, and send it back:

${form}

If we don't hear back within 3 days, your request will be closed.`;
}

export function reminderMessage(groupName: string): string {
  return `Assalamu alaikum, a quick reminder to send your details so we can review your request to join ${groupName}. Copy the message above, fill it in, and send it back. Requests close after 3 days.`;
}

export const RECEIVED_MESSAGE = "Thank you, we received your details. We'll review your request soon.";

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
