// Fajr time and "should the daily job run now?". Pure: no I/O.
import { CalculationMethod, Coordinates, PrayerTimes } from "adhan";

/**
 * Fajr on a calendar date ("2026-12-11") at the given place, using the Qatar
 * calculation method, plus an offset in minutes. Returns the exact instant.
 */
export function fajrTime(dateStr: string, lat: number, lng: number, offsetMinutes = 0): Date {
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  // adhan reads the year/month/day with local getters, so build the date from local parts.
  const times = new PrayerTimes(new Coordinates(lat, lng), new Date(y, m - 1, d, 12), CalculationMethod.Qatar());
  return new Date(times.fajr.getTime() + offsetMinutes * 60_000);
}

/**
 * The one scheduling rule: run if we're past today's Fajr and haven't run today.
 * This also covers catch-up: if the server was off at Fajr, it runs as soon as it's back.
 */
export function shouldRunDaily(now: Date, todaysFajr: Date, lastRunDate: string | undefined, today: string): boolean {
  return now.getTime() >= todaysFajr.getTime() && lastRunDate !== today;
}
