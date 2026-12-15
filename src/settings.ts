// Settings changed from the dashboard, stored in the database.
// .env values are only first-run defaults: once something is saved in the
// dashboard, the database wins.
import type { Config } from "./config.ts";
import { parseStoredTiming, SENDING_DEFAULTS, type Timing } from "./core/timing.ts";
import { warmupCap, warmupDay } from "./core/warmup.ts";
import type { Repo } from "./db/queries.ts";
import { Groups, type GroupDirectory } from "./groups.ts";

type SettingsConfig = Pick<
  Config,
  "GROUP_JID" | "GROUP_NAME" | "SEND_DELAY_MIN_SEC" | "SEND_DELAY_MAX_SEC" | "REMINDER_AFTER_HOURS" | "REPLY_DEADLINE_HOURS" | "MAX_MESSAGES_PER_DAY"
>;

/** What the bot reads from settings while it works. */
export interface BotSettings {
  timing(): Timing;
  groups: GroupDirectory;
  /** Send the admin a WhatsApp message when someone reaches Needs review. */
  notifyAdminOnReview?(): boolean;
  /** Today's daily message cap (lower during warm-up). */
  dailyCap?(): number;
}

export class Settings implements BotSettings {
  private readonly repo: Repo;
  private readonly config: SettingsConfig;
  readonly groups: Groups;

  constructor(repo: Repo, config: SettingsConfig) {
    this.repo = repo;
    this.config = config;
    this.groups = new Groups(repo);
    this.groups.ensureFromEnv(config.GROUP_JID, config.GROUP_NAME);
  }

  /** .env values are only the defaults until timing is saved in the dashboard. */
  defaultTiming(): Timing {
    const c = this.config;
    return {
      introDelaySec: { min: c.SEND_DELAY_MIN_SEC, max: c.SEND_DELAY_MAX_SEC },
      quietMin: { min: 2, max: 4 },
      gapSec: { min: Math.max(5, c.SEND_DELAY_MIN_SEC), max: Math.max(5, c.SEND_DELAY_MAX_SEC) },
      reminderAfterHours: c.REMINDER_AFTER_HOURS,
      reminderCount: 1,
      replyDeadlineHours: c.REPLY_DEADLINE_HOURS,
      maxPerDay: c.MAX_MESSAGES_PER_DAY,
      ...structuredClone(SENDING_DEFAULTS),
    };
  }

  timing(): Timing {
    return parseStoredTiming(this.repo.getMeta("timing"), this.defaultTiming());
  }

  setTiming(t: Timing): void {
    this.repo.setMeta("timing", JSON.stringify(t));
  }

  // ── Warm-up for a new number ──

  /** On by default. */
  warmupEnabled(): boolean {
    return this.repo.getMeta("warmup_enabled") !== "0";
  }

  setWarmupEnabled(on: boolean): void {
    this.repo.setMeta("warmup_enabled", on ? "1" : "0");
  }

  /** Called when a phone is freshly linked: the cap starts low again. */
  startWarmup(): void {
    if (this.warmupEnabled()) this.repo.setMeta("warmup_started_at", this.repo.now().toISOString());
  }

  /** Day of the warm-up (1 to 14), or undefined when not warming up. */
  warmupDay(): number | undefined {
    return this.warmupEnabled() ? warmupDay(this.repo.getMeta("warmup_started_at"), this.repo.now()) : undefined;
  }

  /** Today's daily message cap: the normal cap, or lower during warm-up. */
  dailyCap(): number {
    const normal = this.timing().maxPerDay;
    return this.warmupEnabled() ? warmupCap(normal, this.repo.getMeta("warmup_started_at"), this.repo.now()) : normal;
  }

  // ── Alerts ──

  /** ntfy topic URL or any webhook; undefined = no alerts. */
  alertUrl(): string | undefined {
    return this.repo.getMeta("alert_url") || undefined;
  }

  setAlertUrl(url: string | undefined): void {
    this.repo.setMeta("alert_url", url ?? "");
  }

  /** Send the admin a WhatsApp message when someone reaches Needs review (off by default). */
  notifyAdminOnReview(): boolean {
    return this.repo.getMeta("notify_admin_review") === "1";
  }

  setNotifyAdminOnReview(on: boolean): void {
    this.repo.setMeta("notify_admin_review", on ? "1" : "0");
  }
}
