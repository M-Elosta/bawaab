// Timing settings and their limits. Pure: no I/O.
// Delays are ranges: a fresh random value is picked every time, so the bot's
// timing never looks automated. Picks follow a bell curve (Gaussian) centred
// in the middle of the range and clamped to it, like a person's timing.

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
  /** No outgoing messages from `start` to `end` (local "HH:MM"). Equal times: no quiet hours. */
  quietHours: { start: string; end: string };
  /** Minutes between two cold messages (intros, reminders: people who haven't messaged the bot). */
  coldGapMin: Range;
  /** Minutes a warm message (a reply to someone who messaged the bot) waits before it goes out, and between two of them. */
  warmDelayMin: Range;
  /** When sending starts again after any pause (quiet hours, a hold, a lock): the first cold message goes this many minutes later. */
  releaseColdMin: Range;
  /** Minutes after a join request before the opener goes (if they haven't written). */
  openerDelayMin: Range;
  /** An opener that would fall in the quiet hours goes this many minutes after they end instead (never exactly at the end). */
  morningMin: Range;
  /** Seconds before an applicant's message is marked as read. */
  readDelaySec: Range;
  /** Seconds between two approvals or rejections in WhatsApp. */
  groupOpGapSec: Range;
  /** Minutes an approval or rejection waits after it's decided, before it goes to WhatsApp (never instant). */
  decisionDelayMin: Range;
  /** Minutes nothing goes out after linking, reconnecting or restarting, and after Start sending or turning sending back on. */
  afterConnectMin: Range;
  /** Openers a day in the first `newNumberDays` days after a new link, and after that. */
  openersPerDayNew: number;
  openersPerDay: number;
  newNumberDays: number;
}

/** Defaults for the sending rules added later, so older saved timing keeps working. */
export const SENDING_DEFAULTS: Pick<
  Timing,
  | "quietHours"
  | "coldGapMin"
  | "warmDelayMin"
  | "releaseColdMin"
  | "openerDelayMin"
  | "morningMin"
  | "readDelaySec"
  | "groupOpGapSec"
  | "decisionDelayMin"
  | "afterConnectMin"
  | "openersPerDayNew"
  | "openersPerDay"
  | "newNumberDays"
> = {
  quietHours: { start: "23:00", end: "08:00" },
  coldGapMin: { min: 60, max: 180 },
  warmDelayMin: { min: 3, max: 20 },
  // Never right away: at least 10 minutes after sending starts again.
  releaseColdMin: { min: 10, max: 180 },
  openerDelayMin: { min: 30, max: 180 },
  morningMin: { min: 5, max: 180 },
  // A bell curve centred on 30 seconds.
  readDelaySec: { min: 5, max: 55 },
  groupOpGapSec: { min: 30, max: 120 },
  decisionDelayMin: { min: 20, max: 240 },
  // After a link, a reconnect or a restart: nothing at all for 20 minutes to an hour.
  afterConnectMin: { min: 20, max: 60 },
  openersPerDayNew: 3,
  openersPerDay: 5,
  newNumberDays: 14,
};

/** Ranges added after the first version: missing from a form or an old export means the default. */
const NEWER_RANGES = ["coldGapMin", "warmDelayMin", "releaseColdMin", "openerDelayMin", "morningMin", "readDelaySec", "groupOpGapSec", "decisionDelayMin", "afterConnectMin"] as const;
const NEWER_NUMBERS = ["openersPerDayNew", "openersPerDay", "newNumberDays"] as const;

// Big values are fine (many minutes or hours, in the same unit). No random wait
// can be zero: every delay that decides when something goes out starts at 1 or more.
export const TIMING_LIMITS = {
  introDelaySec: { min: 0, max: 3600 },
  quietMin: { min: 1, max: 10080 },
  gapSec: { min: 5, max: 86400 },
  reminderAfterHours: { min: 1, max: 168 },
  reminderCount: { min: 0, max: 3 },
  replyDeadlineHours: { min: 6, max: 720 },
  maxPerDay: { min: 1, max: 1000 },
  // Cold messages (to people who haven't written) are always at least an hour apart.
  coldGapMin: { min: 60, max: 10080 },
  releaseColdMin: { min: 1, max: 10080 },
  openerDelayMin: { min: 1, max: 10080 },
  // Never exactly when the quiet hours end.
  morningMin: { min: 1, max: 1440 },
  readDelaySec: { min: 5, max: 3600 },
  groupOpGapSec: { min: 10, max: 86400 },
  // Approvals and rejections are never instant.
  decisionDelayMin: { min: 1, max: 10080 },
  // Never right away after a link, a reconnect or a restart.
  afterConnectMin: { min: 1, max: 10080 },
  openersPerDayNew: { min: 0, max: 50 },
  openersPerDay: { min: 0, max: 100 },
  newNumberDays: { min: 0, max: 60 },
  warmDelayMin: { min: 1, max: 10080 },
} as const;

/**
 * The standard normal value below which a fraction `p` of values fall (inverse
 * normal CDF, Acklam's approximation, accurate to about 1e-9). p = 0.5 gives 0.
 */
export function normalQuantile(p: number): number {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - low) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) / (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

/**
 * A Gaussian (bell curve) value between min and max: centred in the middle, with
 * the range covering 3 standard deviations each side, clamped to the range.
 * One uniform random number in, so a fixed random gives a fixed result (0.5 -> the middle).
 */
export function gaussianBetween(min: number, max: number, random: () => number = Math.random): number {
  if (max <= min) return min;
  const mid = (min + max) / 2;
  const sd = (max - min) / 6;
  const value = mid + sd * normalQuantile(random());
  return Math.min(max, Math.max(min, value));
}

/** A Gaussian value centred on `centre` with spread `sd`, clamped to [min, max]. */
export function gaussianAround(centre: number, sd: number, min: number, max: number, random: () => number = Math.random): number {
  return Math.min(max, Math.max(min, centre + sd * normalQuantile(random())));
}

/** A Gaussian random value in the range (inclusive), as a whole number. */
export function pick(range: Range, random: () => number = Math.random): number {
  return Math.round(gaussianBetween(range.min, range.max, random));
}

/** "23:00" -> minutes since midnight, or undefined if not a valid "HH:MM". */
export function parseClock(v: string): number | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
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
  quietHours: "Quiet hours",
  coldGapMin: "Gap between cold messages (minutes)",
  warmDelayMin: "Delay before a warm message (minutes)",
  releaseColdMin: "First cold message after a pause (minutes)",
  openerDelayMin: "Opener after a join request (minutes)",
  morningMin: "Opener, reply, approval or rejection after the quiet hours end (minutes)",
  readDelaySec: "Read receipts (seconds)",
  groupOpGapSec: "Between approvals and rejections (seconds)",
  decisionDelayMin: "Approvals and rejections: wait after the decision (minutes)",
  afterConnectMin: "Nothing goes out after linking, reconnecting or restarting (minutes)",
  openersPerDayNew: "Openers a day for a new number",
  openersPerDay: "Openers a day",
  newNumberDays: "Days a number counts as new",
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
  const range = (key: "introDelaySec" | "quietMin" | "gapSec" | (typeof NEWER_RANGES)[number]): Range => {
    // Ranges added later: missing from a form or an old export means the default.
    if ((NEWER_RANGES as readonly string[]).includes(key) && input[`${key}_min`] === undefined && input[`${key}_max`] === undefined) {
      return { ...SENDING_DEFAULTS[key as (typeof NEWER_RANGES)[number]] };
    }
    // The intro delay is no longer used (the opener has its own delay) and no longer on the Timing page.
    if (key === "introDelaySec" && input.introDelaySec_min === undefined && input.introDelaySec_max === undefined) {
      return { min: 20, max: 90 };
    }
    const lim = TIMING_LIMITS[key];
    const r = { min: num(`${key}_min`, `${LABELS[key]}, from`, lim), max: num(`${key}_max`, `${LABELS[key]}, to`, lim) };
    if (r.min > r.max) errors.push(`${LABELS[key]}: "from" can't be more than "to".`);
    return r;
  };
  const newerNum = (key: (typeof NEWER_NUMBERS)[number]): number =>
    input[key] === undefined ? SENDING_DEFAULTS[key] : num(key, LABELS[key], TIMING_LIMITS[key]);
  const clockPair = (): Timing["quietHours"] => {
    const start = input.quietStart;
    const end = input.quietEnd;
    if (start === undefined && end === undefined) return { ...SENDING_DEFAULTS.quietHours };
    const out = { start: (start ?? "").trim(), end: (end ?? "").trim() };
    if (parseClock(out.start) === undefined || parseClock(out.end) === undefined) errors.push(`${LABELS.quietHours}: use times like 23:00 and 08:00.`);
    return out;
  };
  const timing: Timing = {
    introDelaySec: range("introDelaySec"),
    quietMin: range("quietMin"),
    gapSec: range("gapSec"),
    // Reminders are no longer sent; the setting is no longer on the Timing page.
    reminderAfterHours: input.reminderAfterHours === undefined ? 24 : num("reminderAfterHours", LABELS.reminderAfterHours, TIMING_LIMITS.reminderAfterHours),
    // No reminders are sent any more; the old value is only kept when a form or file still has it.
    reminderCount: input.reminderCount === undefined ? 0 : num("reminderCount", LABELS.reminderCount, TIMING_LIMITS.reminderCount),
    replyDeadlineHours:
      input.replyDeadlineDays !== undefined
        ? num("replyDeadlineDays", "Close requests after (days)", DEADLINE_DAYS_LIMITS) * 24
        : num("replyDeadlineHours", LABELS.replyDeadlineHours, TIMING_LIMITS.replyDeadlineHours),
    maxPerDay: num("maxPerDay", LABELS.maxPerDay, TIMING_LIMITS.maxPerDay),
    quietHours: clockPair(),
    coldGapMin: range("coldGapMin"),
    warmDelayMin: range("warmDelayMin"),
    releaseColdMin: range("releaseColdMin"),
    openerDelayMin: range("openerDelayMin"),
    morningMin: range("morningMin"),
    readDelaySec: range("readDelaySec"),
    groupOpGapSec: range("groupOpGapSec"),
    decisionDelayMin: range("decisionDelayMin"),
    afterConnectMin: range("afterConnectMin"),
    openersPerDayNew: newerNum("openersPerDayNew"),
    openersPerDay: newerNum("openersPerDay"),
    newNumberDays: newerNum("newNumberDays"),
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
    for (const k of ["introDelaySec", "quietMin", "gapSec", ...NEWER_RANGES] as const) {
      flat[`${k}_min`] = String(merged[k]?.min);
      flat[`${k}_max`] = String(merged[k]?.max);
    }
    for (const k of NEWER_NUMBERS) flat[k] = String(merged[k]);
    // Saved before cold messages had to be at least an hour apart: use at least an hour
    // (the saved value itself is left as it is).
    // Saved before a wait could not be zero (or below a newer minimum): raise it to the
    // minimum, so the rest of the saved timing is kept instead of falling back to the defaults.
    for (const k of ["quietMin", "gapSec", ...NEWER_RANGES] as const) {
      const lim = TIMING_LIMITS[k];
      for (const end of ["min", "max"] as const) {
        const v = Number(flat[`${k}_${end}`]);
        if (Number.isFinite(v) && v < lim.min) flat[`${k}_${end}`] = String(lim.min);
      }
    }
    const coldMin = Number(flat.coldGapMin_min);
    const coldMax = Number(flat.coldGapMin_max);
    if (Number.isFinite(coldMin) && coldMin < TIMING_LIMITS.coldGapMin.min) flat.coldGapMin_min = String(TIMING_LIMITS.coldGapMin.min);
    if (Number.isFinite(coldMax) && coldMax < TIMING_LIMITS.coldGapMin.min) flat.coldGapMin_max = String(TIMING_LIMITS.coldGapMin.min);
    flat.quietStart = String(merged.quietHours?.start);
    flat.quietEnd = String(merged.quietHours?.end);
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
    t.reminderAfterHours !== defaults.reminderAfterHours ||
    t.quietHours.start !== defaults.quietHours.start ||
    t.quietHours.end !== defaults.quietHours.end ||
    !same(t.coldGapMin, defaults.coldGapMin) ||
    !same(t.warmDelayMin, defaults.warmDelayMin) ||
    !same(t.releaseColdMin, defaults.releaseColdMin) ||
    !same(t.openerDelayMin, defaults.openerDelayMin) ||
    !same(t.morningMin, defaults.morningMin) ||
    !same(t.readDelaySec, defaults.readDelaySec) ||
    !same(t.groupOpGapSec, defaults.groupOpGapSec) ||
    !same(t.decisionDelayMin, defaults.decisionDelayMin) ||
    !same(t.afterConnectMin, defaults.afterConnectMin) ||
    t.openersPerDayNew !== defaults.openersPerDayNew ||
    t.openersPerDay !== defaults.openersPerDay ||
    t.newNumberDays !== defaults.newNumberDays
  );
}
