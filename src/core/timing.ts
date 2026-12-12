// Timing settings and their limits. Pure: no I/O.
// Delays are ranges: a fresh random value is picked every time, so the bot's
// timing never looks automated.

export interface Range {
  min: number;
  max: number;
}

export interface Timing {
  /** Seconds between a join request and the intro. */
  introDelaySec: Range;
  /** Minutes of quiet after the applicant's last message before moving to review. */
  quietMin: Range;
  /** Seconds between two outgoing messages. */
  gapSec: Range;
  /** Hours after the intro for the first reminder; reminder k is due at k times this. */
  reminderAfterHours: number;
  /** How many reminders (0 to 3). */
  reminderCount: number;
  /** Hours after the intro before an applicant who never replied is expired. */
  replyDeadlineHours: number;
  /** Most messages sent per day. */
  maxPerDay: number;
}

export const TIMING_LIMITS = {
  introDelaySec: { min: 0, max: 3600 },
  quietMin: { min: 1, max: 60 },
  gapSec: { min: 5, max: 3600 },
  reminderAfterHours: { min: 1, max: 168 },
  reminderCount: { min: 0, max: 3 },
  replyDeadlineHours: { min: 6, max: 720 },
  maxPerDay: { min: 1, max: 1000 },
} as const;

/** A random value in the range (inclusive), as a whole number. */
export function pick(range: Range, random: () => number = Math.random): number {
  return Math.round(range.min + (range.max - range.min) * random());
}

export type TimingResult = { ok: true; timing: Timing } | { ok: false; errors: string[] };

const LABELS: Record<keyof Timing, string> = {
  introDelaySec: "Delay before the intro (seconds)",
  quietMin: "Quiet period after their last message (minutes)",
  gapSec: "Gap between outgoing messages (seconds)",
  reminderAfterHours: "Hours before the first reminder",
  reminderCount: "Reminders",
  replyDeadlineHours: "Close requests after (hours)",
  maxPerDay: "Messages a day",
};

/** The settings page asks for whole days: "Close requests after [3] days with no reply". */
export const DEADLINE_DAYS_LIMITS = { min: 1, max: 30 } as const;

/** Check timing from the settings form (all numbers as text). Lists every problem. */
export function validateTiming(input: Record<string, string | undefined>): TimingResult {
  const errors: string[] = [];
  const num = (key: string, label: string, lim: { min: number; max: number }): number => {
    const raw = (input[key] ?? "").trim();
    const n = Number(raw);
    if (raw === "" || !Number.isInteger(n)) {
      errors.push(`${label}: enter a whole number.`);
      return lim.min;
    }
    if (n < lim.min || n > lim.max) errors.push(`${label}: must be between ${lim.min} and ${lim.max}.`);
    return n;
  };
  const range = (key: "introDelaySec" | "quietMin" | "gapSec"): Range => {
    const lim = TIMING_LIMITS[key];
    const r = { min: num(`${key}_min`, `${LABELS[key]}, from`, lim), max: num(`${key}_max`, `${LABELS[key]}, to`, lim) };
    if (r.min > r.max) errors.push(`${LABELS[key]}: "from" can't be more than "to".`);
    return r;
  };
  const timing: Timing = {
    introDelaySec: range("introDelaySec"),
    quietMin: range("quietMin"),
    gapSec: range("gapSec"),
    reminderAfterHours: num("reminderAfterHours", LABELS.reminderAfterHours, TIMING_LIMITS.reminderAfterHours),
    reminderCount: num("reminderCount", LABELS.reminderCount, TIMING_LIMITS.reminderCount),
    replyDeadlineHours:
      input.replyDeadlineDays !== undefined
        ? num("replyDeadlineDays", "Close requests after (days)", DEADLINE_DAYS_LIMITS) * 24
        : num("replyDeadlineHours", LABELS.replyDeadlineHours, TIMING_LIMITS.replyDeadlineHours),
    maxPerDay: num("maxPerDay", LABELS.maxPerDay, TIMING_LIMITS.maxPerDay),
  };
  if (timing.reminderCount > 0 && timing.reminderAfterHours * timing.reminderCount >= timing.replyDeadlineHours) {
    errors.push("The last reminder must come before requests close: send fewer reminders, send them sooner, or close requests later.");
  }
  return errors.length ? { ok: false, errors } : { ok: true, timing };
}

/** Turn a stored JSON value back into Timing, falling back to the defaults for anything missing or broken. */
export function parseStoredTiming(json: string | undefined, defaults: Timing): Timing {
  if (!json) return defaults;
  try {
    const v = JSON.parse(json) as Partial<Timing>;
    const flat: Record<string, string> = {};
    const merged = { ...defaults, ...v };
    for (const k of ["introDelaySec", "quietMin", "gapSec"] as const) {
      flat[`${k}_min`] = String(merged[k]?.min);
      flat[`${k}_max`] = String(merged[k]?.max);
    }
    for (const k of ["reminderAfterHours", "reminderCount", "replyDeadlineHours", "maxPerDay"] as const) flat[k] = String(merged[k]);
    const r = validateTiming(flat);
    return r.ok ? r.timing : defaults;
  } catch {
    return defaults;
  }
}

/** The deadline in whole days for the settings page (72 hours -> 3). */
export function deadlineDays(hours: number): number {
  return Math.min(DEADLINE_DAYS_LIMITS.max, Math.max(DEADLINE_DAYS_LIMITS.min, Math.round(hours / 24)));
}

/** Are any of the advanced timing settings different from the defaults? */
export function advancedTimingChanged(t: Timing, defaults: Timing): boolean {
  const same = (a: Range, b: Range) => a.min === b.min && a.max === b.max;
  return (
    !same(t.introDelaySec, defaults.introDelaySec) ||
    !same(t.quietMin, defaults.quietMin) ||
    !same(t.gapSec, defaults.gapSec) ||
    t.reminderAfterHours !== defaults.reminderAfterHours
  );
}
