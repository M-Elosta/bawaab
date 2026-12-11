// Settings changed from the dashboard (/settings), stored in the meta table.
// .env GROUP_JID / GROUP_NAME are only first-run defaults: once a group is
// chosen in the dashboard, the database wins.
import type { Config } from "./config.ts";
import type { Repo } from "./db/queries.ts";

export interface GroupSettings {
  /** The guarded group's JID, or undefined if none is chosen yet. */
  groupJid(): string | undefined;
  /** The group name used in the bot's messages. */
  groupName(): string;
}

export class Settings implements GroupSettings {
  private readonly repo: Repo;
  private readonly config: Pick<Config, "GROUP_JID" | "GROUP_NAME">;

  constructor(repo: Repo, config: Pick<Config, "GROUP_JID" | "GROUP_NAME">) {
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
}
