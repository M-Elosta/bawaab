// Warm-up for a new number. Pure: no I/O.
// A freshly linked number sends few messages at first: the daily cap starts at 20
// and rises evenly to the normal cap over 14 days.

export const WARMUP_START_CAP = 20;
export const WARMUP_DAYS = 14;

export function warmupCap(normalCap: number, startedAt: string | undefined, now: Date): number {
  if (!startedAt || normalCap <= WARMUP_START_CAP) return normalCap;
  const days = (now.getTime() - new Date(startedAt).getTime()) / 86_400_000;
  if (!(days >= 0) || days >= WARMUP_DAYS) return normalCap;
  return Math.min(normalCap, Math.round(WARMUP_START_CAP + ((normalCap - WARMUP_START_CAP) * days) / WARMUP_DAYS));
}

/** Day of the warm-up (1 to 14), or undefined when not warming up. */
export function warmupDay(startedAt: string | undefined, now: Date): number | undefined {
  if (!startedAt) return undefined;
  const days = (now.getTime() - new Date(startedAt).getTime()) / 86_400_000;
  return days >= 0 && days < WARMUP_DAYS ? Math.floor(days) + 1 : undefined;
}
