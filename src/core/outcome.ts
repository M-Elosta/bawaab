// How a finished application ended, and how long a waiting one has before it's
// closed, in plain words for the applications list. Pure: no I/O.
import type { Application } from "../db/queries.ts";
import { hoursUntilExpiry, type OffPeriod } from "./deadlines.ts";

export interface Ending {
  /** One plain sentence: who decided and why. */
  text: string;
  /** Decided by the bot on its own (blacklist or no reply), not by a person. */
  auto: boolean;
  /** Rejected because the phone number or Andrew ID was on the blacklist (or was added to it). */
  blacklist: boolean;
}

const WHO: Record<string, string> = { user: "you", agent: "the AI agent", bot: "the bot", whatsapp: "an admin in WhatsApp" };

/** A whole number of days when it divides, else hours: "3 days", "36 hours". */
export function deadlineWords(hours: number): string {
  if (hours % 24 === 0) return hours === 24 ? "1 day" : `${hours / 24} days`;
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

/**
 * `actions` are the history entries of this application (oldest first). The bot's
 * own blacklist rejection is "blacklisted"; a request rejected on arrival because
 * of the blacklist counts too (the caller maps it to "blacklisted").
 */
export function howItEnded(app: Pick<Application, "state" | "decidedBy">, actions: readonly string[], deadlineHours: number): Ending {
  const has = (a: string) => actions.includes(a);
  const who = WHO[app.decidedBy ?? ""] ?? "someone";
  switch (app.state) {
    case "APPROVED":
      if (has("approved_in_whatsapp")) return { text: "Approved by an admin inside WhatsApp", auto: false, blacklist: false };
      return { text: `Approved by ${who}`, auto: false, blacklist: false };
    case "REJECTED":
      if (has("blacklisted")) return { text: "Auto-rejected: on the blacklist", auto: true, blacklist: true };
      if (has("rejected_and_blacklisted")) return { text: `Rejected by ${who}, and added to the blacklist`, auto: false, blacklist: true };
      return { text: `Rejected by ${who}`, auto: false, blacklist: false };
    case "EXPIRED":
      return { text: `Auto-rejected: no reply within ${deadlineWords(deadlineHours)}`, auto: true, blacklist: false };
    case "CANCELLED":
      if (has("withdrawn")) return { text: "Cancelled: they withdrew their request themselves", auto: false, blacklist: false };
      if (has("request_gone")) return { text: "Cancelled: the request was already gone from WhatsApp when the bot tried", auto: false, blacklist: false };
      return { text: "Cancelled: handled inside WhatsApp, not by the bot (an admin rejected it there, or it disappeared)", auto: false, blacklist: false };
    default:
      return { text: "Still open", auto: false, blacklist: false };
  }
}

/** The Outcome filter on the Done list, in plain words. */
export const DONE_FILTER_LABELS = {
  APPROVED: "Approved",
  REJECTED: "Rejected (by a person or the blacklist)",
  EXPIRED: "Auto-rejected: no reply",
  CANCELLED: "Cancelled: withdrawn or handled in WhatsApp",
} as const;

/**
 * The countdown on Waiting for reply: how long until the bot closes the request
 * (it then still waits its random time before WhatsApp is told).
 */
export function timeLeftText(app: Application, now: Date, deadlineHours: number, off: readonly OffPeriod[], receivingOff: boolean): string {
  if (receivingOff) return "Paused: replies are switched off";
  const left = hoursUntilExpiry(app, now, deadlineHours, off);
  if (left === undefined) return `${deadlineWords(deadlineHours)} once the first message goes out`;
  if (left <= 0) return "Time's up: closed at the next morning check, then rejected after a random wait";
  return `${formatLeft(left)} left`;
}

/** "2 days 5 hours", "5 hours", "40 minutes". */
export function formatLeft(hours: number): string {
  const totalMin = Math.max(1, Math.ceil(hours * 60));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  const part = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  if (d > 0) return h > 0 ? `${part(d, "day")} ${part(h, "hour")}` : part(d, "day");
  if (h > 0) return part(h, "hour");
  return part(m, "minute");
}
