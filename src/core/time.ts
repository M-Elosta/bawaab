// Date helpers. Pure: no I/O. Times are stored as UTC ISO strings and shown
// in a display time zone (Asia/Qatar).

export const DEFAULT_TZ = "Asia/Qatar";

function parts(date: Date, tz: string): Record<string, string> {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const out: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out;
}

/** Calendar date in the time zone, e.g. "2026-12-11". */
export function localDate(date: Date, tz = DEFAULT_TZ): string {
  const p = parts(date, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

export function localYear(date: Date, tz = DEFAULT_TZ): number {
  return Number(parts(date, tz).year);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-11T05:30:00.000Z" -> "11 Dec 2026, 08:30" in Asia/Qatar. Empty string for null. */
export function formatLocal(iso: string | null | undefined, tz = DEFAULT_TZ): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = parts(d, tz);
  return `${Number(p.day)} ${MONTHS[Number(p.month) - 1]} ${p.year}, ${p.hour}:${p.minute}`;
}

/** "15:42" in the given time zone. */
export function formatClock(iso: string | null | undefined, tz = DEFAULT_TZ): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = parts(d, tz);
  return `${p.hour}:${p.minute}`;
}

/** Offset of the time zone from UTC at that instant, in milliseconds (Qatar: +3h). */
function offsetMs(date: Date, tz: string): number {
  const p = parts(date, tz);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The instant local midnight starts on that calendar date ("2026-12-11" -> 2026-12-10T21:00Z for Qatar). */
export function startOfLocalDay(dateStr: string, tz = DEFAULT_TZ): Date {
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - offsetMs(new Date(guess), tz);
  return new Date(guess - offsetMs(new Date(first), tz));
}

export function addHours(date: Date, hours: number): Date {
  return new Date(date.getTime() + hours * 3_600_000);
}

export function addDays(date: Date, days: number): Date {
  return addHours(date, days * 24);
}

/** Next calendar date: "2026-12-31" -> "2027-01-01". */
export function nextDate(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
