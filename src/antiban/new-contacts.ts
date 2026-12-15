// New-contact limits: how many strangers the bot may write to (openers), and
// whether enough of them reply. WhatsApp watches how fast a number reaches new
// people and how many of them answer; a low reply rate looks like spam.
//
// Based on src/contactGraph.ts (a daily limit on messages to strangers) and the
// TopologyThrottler in src/topologyThrottler.ts (a 30% reply rate needed before
// more cold contact) from
// baileys-antiban by Kobus Wentzel (MIT License, see THIRD_PARTY_NOTICES). Rewritten:
// openers per day (lower for a newly linked number) and a reply-rate check over
// the last openers; the times are passed in. No timers, network calls, file
// reads or environment variables. Pure.

export interface NewContactLimits {
  /** Openers a day in the first `newNumberDays` days after a new link. */
  openersPerDayNew: number;
  /** Openers a day after that. */
  openersPerDay: number;
  newNumberDays: number;
}

export const NEW_CONTACT_DEFAULTS: NewContactLimits = { openersPerDayNew: 3, openersPerDay: 5, newNumberDays: 14 };

/** Need at least this share of replies to keep sending openers. */
export const MIN_REPLY_RATE = 0.3;
/** Look at this many of the latest openers. */
export const REPLY_SAMPLE = 10;
/** An opener counts once it had this long to get a reply. */
export const REPLY_WINDOW_MS = 24 * 60 * 60_000;
/** Below the rate: no openers for this long. */
export const OPENER_PAUSE_MS = 24 * 60 * 60_000;

const DAY = 24 * 60 * 60_000;

/** Today's opener limit: lower for the first days after a new link (unknown link time: the normal limit). */
export function openersPerDay(now: number, newLinkAt: number | undefined, limits: NewContactLimits): number {
  const isNew = newLinkAt !== undefined && now - newLinkAt < limits.newNumberDays * DAY;
  return isNew ? limits.openersPerDayNew : limits.openersPerDay;
}

export interface SentOpener {
  /** When it was sent (ms). */
  sentAt: number;
  /** When the person first wrote after it (ms), or null. */
  repliedAt: number | null;
}

/**
 * The share of the last 10 openers that got a reply, counting only openers that
 * had a day to get one. Undefined until there are 10 such openers.
 */
export function replyRate(openers: readonly SentOpener[], now: number): number | undefined {
  const old = openers.filter((o) => now - o.sentAt >= REPLY_WINDOW_MS).sort((a, b) => b.sentAt - a.sentAt).slice(0, REPLY_SAMPLE);
  if (old.length < REPLY_SAMPLE) return undefined;
  return old.filter((o) => o.repliedAt !== null && o.repliedAt >= o.sentAt).length / old.length;
}
