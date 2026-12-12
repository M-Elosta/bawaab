// Opens the SQLite database and applies migrations.
import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactNumbers, upgradeLegacyForm, type FormField } from "../core/form.ts";
import { parseStoredTexts, upgradeLegacyTexts } from "../core/texts.ts";

export type DB = Database.Database;

const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");

/** Open (or create) the database file. Use ":memory:" in tests. */
export function openDb(path: string): DB {
  const db = new Database(path);
  db.pragma("journal_mode = WAL"); // readers don't block the writer
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000"); // wait instead of failing if another process (daily-now) writes
  migrate(db);
  // Data stored before "never store long digit runs" was a rule: clean it now (cheap, runs every start).
  const rows = db.prepare("SELECT id, text FROM messages WHERE direction = 'in' AND text GLOB '*[0-9][0-9][0-9][0-9][0-9][0-9]*'").all() as { id: number; text: string }[];
  const update = db.prepare("UPDATE messages SET text = ? WHERE id = ?");
  for (const r of rows) {
    const clean = redactNumbers(r.text);
    if (clean !== r.text) update.run(clean, r.id);
  }
  return db;
}

/**
 * Data changes that SQL can't do well (JSON columns), run right after the .sql file
 * with the same number, in the same transaction.
 */
const CODE_STEPS: Record<number, (db: DB) => void> = {
  6: (db) => {
    const rows = db.prepare("SELECT jid, form_json, texts_json FROM groups").all() as { jid: string; form_json: string | null; texts_json: string | null }[];
    const update = db.prepare("UPDATE groups SET form_json = ?, texts_json = ? WHERE jid = ?");
    for (const r of rows) {
      let form = r.form_json;
      if (form) {
        try {
          const list = JSON.parse(form) as FormField[];
          if (Array.isArray(list)) form = JSON.stringify(upgradeLegacyForm(list));
        } catch {
          // Unreadable: leave it; the app falls back to the default form.
        }
      }
      const texts = r.texts_json ? JSON.stringify(upgradeLegacyTexts(parseStoredTexts(r.texts_json))) : null;
      update.run(form, texts, r.jid);
    }
  },
};

/**
 * Apply numbered .sql files (001_x.sql, 002_y.sql ...) that haven't run yet, in order.
 * The number of the last applied file is kept in meta.schema_version.
 */
export function migrate(db: DB, dir = MIGRATIONS_DIR): number {
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
  let version = row ? Number(row.value) : 0;

  const files = readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();
  // Some migrations rebuild a table (SQLite can't change a CHECK rule in place).
  // That needs foreign keys off while it runs; they are checked again afterwards.
  const fkWasOn = db.pragma("foreign_keys", { simple: true }) === 1;
  db.pragma("foreign_keys = OFF");
  try {
    for (const file of files) {
      const number = Number(file.split("_")[0]);
      if (number <= version) continue;
      const sql = readFileSync(join(dir, file), "utf8");
      db.transaction(() => {
        db.exec(sql);
        CODE_STEPS[number]?.(db);
        const broken = db.pragma("foreign_key_check") as unknown[];
        if (broken.length > 0) throw new Error(`Migration ${file} broke ${broken.length} foreign key(s)`);
        db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(
          String(number),
        );
      })();
      version = number;
    }
  } finally {
    if (fkWasOn) db.pragma("foreign_keys = ON");
  }
  return version;
}
