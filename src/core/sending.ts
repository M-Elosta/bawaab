// Sending rules: quiet hours, cold and warm messages, when the next one may go.
// Pure: no I/O.
//
// Cold messages go to people who haven't messaged the bot (intros, reminders):
// they wait a long, random gap after the previous cold message. Warm messages
// are replies to someone who did write to the bot ("received", messages from the
// dashboard): they wait a short random delay, and go before cold ones.
import { localDate, nextDate, startOfLocalDay } from "./time.ts";
import { parseClock } from "./timing.ts";

/** Kinds that are always cold: the bot reaches out first. */
const COLD_KINDS = new Set(["intro", "reminder", "reask", "expired"]);

/**
 * Is this message cold? Intros, reminders and "expired" always are. An approval or
 * rejection message is cold only if the person never wrote to the bot. Everything
 * else (received, also received, dashboard messages, alerts to the admin) is warm.
 */
export function isColdMessage(kind: string, recipientHasWritten: boolean): boolean {
  if (COLD_KINDS.has(kind)) return true;
  if (kind === "approved" || kind === "rejected") return !recipientHasWritten;
  return false;
}

/** Minutes since local midnight. */
export function localMinutes(date: Date, tz: string): number {
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}

export interface QuietHours {
  start: string;
  end: string;
}

/** Inside the quiet hours? A window like 23:00 to 08:00 crosses midnight. Equal times: never quiet. */
export function inQuietHours(now: Date, tz: string, quiet: QuietHours): boolean {
  const start = parseClock(quiet.start);
  const end = parseClock(quiet.end);
  if (start === undefined || end === undefined || start === end) return false;
  const m = localMinutes(now, tz);
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/** When the current quiet hours end (the next local `end` time), or undefined if not quiet now. */
export function quietHoursEnd(now: Date, tz: string, quiet: QuietHours): Date | undefined {
  if (!inQuietHours(now, tz, quiet)) return undefined;
  const end = parseClock(quiet.end)!;
  const today = localDate(now, tz);
  const atEnd = (day: string) => new Date(startOfLocalDay(day, tz).getTime() + end * 60_000);
  const todays = atEnd(today);
  return todays.getTime() > now.getTime() ? todays : atEnd(nextDate(today));
}

/**
 * When the next message may go out, or undefined if nothing is waiting.
 * `warmDue` / `coldDue`: the earliest send time of waiting warm / cold messages.
 * `coldAllowedFrom`: cold messages wait at least until then (gap, reconnect hold, reach-out lock).
 * Then the quiet hours push it to their end.
 */
export function nextSendTime(input: {
  now: Date;
  tz: string;
  quiet: QuietHours;
  warmDue?: Date | undefined;
  coldDue?: Date | undefined;
  coldAllowedFrom?: Date | undefined;
}): Date | undefined {
  const { now } = input;
  const later = (a: Date, b: Date | undefined) => (b && b.getTime() > a.getTime() ? b : a);
  const candidates: Date[] = [];
  if (input.warmDue) candidates.push(later(now, input.warmDue));
  if (input.coldDue) candidates.push(later(later(now, input.coldDue), input.coldAllowedFrom));
  if (candidates.length === 0) return undefined;
  const first = candidates.reduce((a, b) => (b.getTime() < a.getTime() ? b : a));
  return quietHoursEnd(first, input.tz, input.quiet) ?? first;
}

/** How long to show "typing..." before a message: about 30 ms per character, 2 to 12 seconds. */
export function typingMs(text: string): number {
  return Math.min(12_000, Math.max(2_000, Math.round(Array.from(text).length * 30)));
}
