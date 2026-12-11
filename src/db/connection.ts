// Opens the SQLite database and applies migrations.
import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactNumbers } from "../core/form.ts";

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
