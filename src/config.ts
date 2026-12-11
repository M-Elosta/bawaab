// Reads settings from environment variables (.env) and checks them with zod.
// parseConfig is pure (no I/O) so it can be unit tested.
import { z } from "zod";
import { PASSWORD_HASH_PATTERN } from "./web/auth.ts";

const int = (min: number, max: number) =>
  z.coerce
    .number({ error: "must be a number" })
    .int({ error: "must be a whole number" })
    .min(min, { error: `must be at least ${min}` })
    .max(max, { error: `must be at most ${max}` });

const isTimeZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const schema = z
  .object({
    // Optional first-run defaults. The group is normally chosen in the dashboard (/settings).
    GROUP_JID: z.string().regex(/^\d+(-\d+)?@g\.us$/, { error: "must look like 120363000000000000@g.us" }).optional(),
    GROUP_NAME: z.string().max(100, { error: "must be at most 100 characters" }).optional(),
    // Dashboard passwords, as hashes made with `npm run hash-password`. Never the plain password.
    USER_PASSWORD_HASH: z
      .string({ error: "is required: run `npm run hash-password` and paste the result here" })
      .regex(PASSWORD_HASH_PATTERN, { error: "must be a hash made with `npm run hash-password` (starts with scrypt:)" }),
    AGENT_PASSWORD_HASH: z
      .string()
      .regex(PASSWORD_HASH_PATTERN, { error: "must be a hash made with `npm run hash-password` (starts with scrypt:)" })
      .optional(),
    ADMIN_PHONE: z
      .string({ error: "is required" })
      .regex(/^\d{8,15}$/, { error: "must be digits only, with country code, e.g. 97412345678" }),
    DASHBOARD_URL: z.url({ protocol: /^https?$/, error: "must be a full http(s) URL" }),
    DIRECTORY_LOOKUP_URL: z
      .url({ protocol: /^https?$/, error: "must be a full http(s) URL or blank" })
      .refine((u) => u.includes("{ANDREW_ID}"), { error: "must contain {ANDREW_ID} where the Andrew ID goes" })
      .optional(),
    LAT: z.coerce.number({ error: "must be a number" }).min(-90).max(90).default(25.2854),
    LNG: z.coerce.number({ error: "must be a number" }).min(-180).max(180).default(51.531),
    FAJR_OFFSET_MINUTES: int(-120, 120).default(0),
    REMINDER_AFTER_HOURS: int(1, 24 * 30).default(24),
    REPLY_DEADLINE_HOURS: int(1, 24 * 30).default(72),
    RETENTION_DAYS: int(1, 3650).default(30),
    MAX_MESSAGES_PER_DAY: int(1, 1000).default(60),
    SEND_DELAY_MIN_SEC: int(0, 3600).default(20),
    SEND_DELAY_MAX_SEC: int(0, 3600).default(90),
    PORT: int(1, 65535).default(8080),
    // Address the dashboard listens on. Keep 127.0.0.1; Docker sets 0.0.0.0 inside the container.
    HOST: z.union([z.ipv4(), z.literal("localhost")], { error: "must be an IP address like 127.0.0.1" }).default("127.0.0.1"),
    TZ: z.string().refine(isTimeZone, { error: "must be a time zone name like Asia/Qatar" }).default("Asia/Qatar"),
  })
  .refine((c) => c.SEND_DELAY_MIN_SEC <= c.SEND_DELAY_MAX_SEC, {
    path: ["SEND_DELAY_MIN_SEC"],
    error: "must not be larger than SEND_DELAY_MAX_SEC",
  })
  .refine((c) => c.REMINDER_AFTER_HOURS < c.REPLY_DEADLINE_HOURS, {
    path: ["REMINDER_AFTER_HOURS"],
    error: "must be smaller than REPLY_DEADLINE_HOURS",
  });

export type Config = z.infer<typeof schema>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function parseConfig(env: Record<string, string | undefined>): Config {
  // Trim values and treat blank ones as "not set", so `KEY=` in .env uses the default.
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const trimmed = value?.trim();
    if (trimmed) cleaned[key] = trimmed;
  }

  const result = schema.safeParse(cleaned);
  if (result.success) return result.data;

  const lines = result.error.issues.map((issue) => {
    const key = issue.path.join(".") || "(config)";
    return `  ${key}: ${issue.message}`;
  });
  throw new ConfigError(
    `Invalid configuration. Fix these in .env (see .env.example):\n${lines.join("\n")}`,
  );
}

// "97412345678" -> "974******78": enough to recognize, not enough to leak in logs.
export function maskPhone(phone: string): string {
  if (phone.length <= 5) return "*".repeat(phone.length);
  return phone.slice(0, 3) + "*".repeat(phone.length - 5) + phone.slice(-2);
}

export function formatConfigSummary(c: Config): string {
  return [
    "Bawwab config:",
    `  group (.env): ${c.GROUP_JID ? `${c.GROUP_NAME ?? "(no name)"} (${c.GROUP_JID})` : "not set"}. The dashboard's /settings page overrides this.`,
    `  admin phone:  ${maskPhone(c.ADMIN_PHONE)}`,
    `  logins:       user${c.AGENT_PASSWORD_HASH ? " and AI agent" : " only (no AGENT_PASSWORD_HASH)"}`,
    `  dashboard:    ${c.DASHBOARD_URL} (served on ${c.HOST}:${c.PORT})`,
    `  directory:    ${c.DIRECTORY_LOOKUP_URL ?? "(not set)"}`,
    `  fajr:         lat ${c.LAT}, lng ${c.LNG}, offset ${c.FAJR_OFFSET_MINUTES} min, shown in ${c.TZ}`,
    `  timing:       reminder after ${c.REMINDER_AFTER_HOURS}h, expire after ${c.REPLY_DEADLINE_HOURS}h, wipe after ${c.RETENTION_DAYS} days`,
    `  sending:      max ${c.MAX_MESSAGES_PER_DAY}/day, ${c.SEND_DELAY_MIN_SEC}-${c.SEND_DELAY_MAX_SEC}s between messages`,
  ].join("\n");
}
