// Settings changed from the dashboard, stored in the database.
// .env values are only first-run defaults: once something is saved in the
// dashboard, the database wins.
import type { Config } from "./config.ts";
import { parseStoredTiming, type Timing } from "./core/timing.ts";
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
    };
  }

  timing(): Timing {
    return parseStoredTiming(this.repo.getMeta("timing"), this.defaultTiming());
  }

  setTiming(t: Timing): void {
    this.repo.setMeta("timing", JSON.stringify(t));
  }
}
