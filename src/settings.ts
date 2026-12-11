// Settings changed from the dashboard (/settings), stored in the meta table.
// .env GROUP_JID / GROUP_NAME are only first-run defaults: once a group is
// chosen in the dashboard, the database wins.
import type { Config } from "./config.ts";
import { DEFAULT_FORM, isFieldId, isFieldType, type FormField } from "./core/form.ts";
import { parseStoredTiming, type Timing } from "./core/timing.ts";
import type { Repo } from "./db/queries.ts";

type SettingsConfig = Pick<
  Config,
  "GROUP_JID" | "GROUP_NAME" | "SEND_DELAY_MIN_SEC" | "SEND_DELAY_MAX_SEC" | "REMINDER_AFTER_HOURS" | "REPLY_DEADLINE_HOURS" | "MAX_MESSAGES_PER_DAY"
>;

export interface GroupSettings {
  /** The guarded group's JID, or undefined if none is chosen yet. */
  groupJid(): string | undefined;
  /** The group name used in the bot's messages. */
  groupName(): string;
}

/** What the bot reads from settings while it works. */
export interface BotSettings extends GroupSettings {
  timing(): Timing;
  /** The form fields applicants fill in. */
  formFields(): FormField[];
}

export class Settings implements BotSettings {
  private readonly repo: Repo;
  private readonly config: SettingsConfig;

  constructor(repo: Repo, config: SettingsConfig) {
    this.repo = repo;
    this.config = config;
  }

  groupJid(): string | undefined {
    return this.repo.getMeta("group_jid") ?? this.config.GROUP_JID;
  }

  groupName(): string {
    return this.repo.getMeta("group_name") ?? this.config.GROUP_NAME ?? "our group";
  }

  /** Where the current group came from, for the status and settings pages. */
  source(): "dashboard" | "env" | "none" {
    if (this.repo.getMeta("group_jid")) return "dashboard";
    return this.config.GROUP_JID ? "env" : "none";
  }

  setGroup(jid: string, name: string): void {
    this.repo.db.transaction(() => {
      this.repo.setMeta("group_jid", jid);
      this.repo.setMeta("group_name", name);
    })();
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

  formFields(): FormField[] {
    const raw = this.repo.getMeta("form_fields");
    if (!raw) return DEFAULT_FORM.map((f) => ({ ...f }));
    try {
      const list = JSON.parse(raw) as unknown[];
      const fields = list.filter(
        (f): f is FormField =>
          !!f && typeof f === "object" && isFieldId((f as FormField).id) && typeof (f as FormField).label === "string" && isFieldType((f as FormField).type),
      );
      return fields.length ? fields : DEFAULT_FORM.map((f) => ({ ...f }));
    } catch {
      return DEFAULT_FORM.map((f) => ({ ...f }));
    }
  }

  setFormFields(fields: FormField[]): void {
    this.repo.setMeta("form_fields", JSON.stringify(fields));
  }
}
