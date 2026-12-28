// One shared logger. pino writes one JSON line per log entry to stdout.
import { pino, type Logger } from "pino";

export type { Logger };

/**
 * WhatsApp IDs of people ("97412345678@s.whatsapp.net", "123456789012345@lid",
 * with or without a ":device" part) are masked in every log line, including what
 * Baileys logs itself: "974*******78@s.whatsapp.net". Group IDs (@g.us) stay.
 */
export function maskJids(line: string): string {
  return line.replace(/(\d{3})(\d+)(\d{2})((?::\d+)?@(?:s\.whatsapp\.net|lid|c\.us))/g, (_m, a: string, mid: string, b: string, rest: string) => `${a}${"*".repeat(mid.length)}${b}${rest}`);
}

export function createLogger(level = process.env.LOG_LEVEL ?? "info"): Logger {
  return pino({ level, base: null, timestamp: pino.stdTimeFunctions.isoTime, hooks: { streamWrite: maskJids } });
}
