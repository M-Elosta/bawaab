// The groups the bot screens, with each group's settings (stored in the groups table).
import { DEFAULT_FORM, isFieldId, isFieldType, type FormField } from "./core/form.ts";
import { parseStoredTexts, type GroupTexts } from "./core/texts.ts";
import type { Repo } from "./db/queries.ts";

export interface GroupConfig {
  jid: string;
  /** Only enabled groups are screened. Events from other groups are ignored. */
  enabled: boolean;
  /** The group's name in the bot's messages ({GROUP_NAME}). */
  name: string;
  form: FormField[];
  texts: GroupTexts;
}

type Row = { jid: string; enabled: number; name: string; form_json: string | null; texts_json: string | null };

function parseForm(json: string | null): FormField[] {
  if (!json) return DEFAULT_FORM.map((f) => ({ ...f }));
  try {
    const list = (JSON.parse(json) as unknown[]).filter(
      (f): f is FormField =>
        !!f && typeof f === "object" && isFieldId((f as FormField).id) && typeof (f as FormField).label === "string" && isFieldType((f as FormField).type),
    );
    return list.length ? list : DEFAULT_FORM.map((f) => ({ ...f }));
  } catch {
    return DEFAULT_FORM.map((f) => ({ ...f }));
  }
}

function toConfig(r: Row): GroupConfig {
  return { jid: r.jid, enabled: r.enabled === 1, name: r.name, form: parseForm(r.form_json), texts: parseStoredTexts(r.texts_json) };
}

/** What the bot needs to know about groups. */
export interface GroupDirectory {
  get(jid: string): GroupConfig | undefined;
  enabled(): GroupConfig[];
  isEnabled(jid: string): boolean;
  /** The form for applications in this group (the default form if the group is unknown). */
  formFor(jid: string): FormField[];
}

export class Groups implements GroupDirectory {
  private readonly repo: Repo;

  constructor(repo: Repo) {
    this.repo = repo;
  }

  list(): GroupConfig[] {
    return (this.repo.db.prepare("SELECT * FROM groups ORDER BY name, jid").all() as Row[]).map(toConfig);
  }

  get(jid: string): GroupConfig | undefined {
    const row = this.repo.db.prepare("SELECT * FROM groups WHERE jid = ?").get(jid) as Row | undefined;
    return row ? toConfig(row) : undefined;
  }

  enabled(): GroupConfig[] {
    return this.list().filter((g) => g.enabled);
  }

  isEnabled(jid: string): boolean {
    return !!this.get(jid)?.enabled;
  }

  formFor(jid: string): FormField[] {
    return this.get(jid)?.form ?? DEFAULT_FORM.map((f) => ({ ...f }));
  }

  /** Create or update a group. Fields left out keep their current value. */
  save(jid: string, changes: { enabled?: boolean; name?: string; form?: FormField[]; texts?: GroupTexts }): GroupConfig {
    const current = this.get(jid);
    const now = this.repo.now().toISOString();
    if (!current) {
      this.repo.db
        .prepare("INSERT INTO groups (jid, enabled, name, form_json, texts_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(jid, changes.enabled ? 1 : 0, changes.name ?? "our group", changes.form ? JSON.stringify(changes.form) : null, changes.texts ? JSON.stringify(changes.texts) : null, now);
    } else {
      this.repo.db
        .prepare("UPDATE groups SET enabled = ?, name = ?, form_json = ?, texts_json = ?, updated_at = ? WHERE jid = ?")
        .run(
          (changes.enabled ?? current.enabled) ? 1 : 0,
          changes.name ?? current.name,
          JSON.stringify(changes.form ?? current.form),
          JSON.stringify(changes.texts ?? current.texts),
          now,
          jid,
        );
    }
    return this.get(jid)!;
  }

  /** First run: if no group is set up yet, enable the one from .env (GROUP_JID / GROUP_NAME). */
  ensureFromEnv(jid: string | undefined, name: string | undefined): void {
    if (!jid || this.list().length > 0) return;
    this.save(jid, { enabled: true, name: name ?? "our group" });
  }
}
