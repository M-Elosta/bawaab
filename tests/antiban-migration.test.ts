// The anti-ban migrations (007 and later) only add: every existing table, column
// and row comes through unchanged. Built from a database at schema 6 (what the
// server ran before this work) with data in every table.
import Database from "better-sqlite3";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/connection.ts";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "db", "migrations");

function atSchema6(): Database.Database {
  const dir = mkdtempSync(join(tmpdir(), "mig6-"));
  for (const f of readdirSync(MIGRATIONS).filter((f) => /^00[1-6]_/.test(f))) copyFileSync(join(MIGRATIONS, f), join(dir, f));
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  expect(migrate(db, dir)).toBe(6);
  return db;
}

function fill(db: Database.Database): void {
  const at = "2026-12-01T10:00:00.000Z";
  db.prepare("INSERT INTO groups (jid, enabled, name, form_json, texts_json, updated_at) VALUES (?, 1, ?, ?, ?, ?)").run(
    "120363000000000000@g.us",
    "Test Group",
    '[{"id":"name","label":"Name","type":"name"}]',
    '{"intro":"My own intro {FORM}","reminder":"r","received":"x","alsoReceived":"a","approved":{"on":false,"text":"y"},"rejected":{"on":false,"text":"n"},"expired":{"on":true,"text":"e"}}',
    at,
  );
  const app = db.prepare(
    `INSERT INTO applications (group_jid, requester_jid, phone, state, requested_at, intro_sent_at, replied_at, decided_at, decided_by, name, andrew_id, grad_year, note, answers, answer_sources, state_since)
     VALUES ('120363000000000000@g.us', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  app.run("1@lid", "97400000001", "WAITING_REPLY", at, at, null, null, null, null, null, null, null, null, null, at);
  app.run("2@lid", "97400000002", "NEEDS_REVIEW", at, at, at, null, null, "Sample Applicant", "nosuchid9", 2028, "a note", '{"name":"Sample Applicant"}', '{"name":{"from":"message","at":"2026-12-01T10:00:00.000Z"}}', at);
  app.run("3@lid", "97400000003", "REJECTED", at, at, at, at, "user", null, null, null, null, null, null, at);
  db.prepare("INSERT INTO events (application_id, at, actor, action, detail) VALUES (2, ?, 'bot', 'replied', 'x')").run(at);
  db.prepare("INSERT INTO messages (application_id, direction, text, at) VALUES (2, 'in', 'Name: Sample Applicant', ?)").run(at);
  db.prepare("INSERT INTO messages (application_id, direction, text, at) VALUES (2, 'out', 'Intro', ?)").run(at);
  db.prepare("INSERT INTO blacklist (kind, value, reason, created_at, group_jid) VALUES ('phone', '97400000099', 'spam', ?, NULL)").run(at);
  // Applicant 3 was rejected on arrival because of this entry.
  db.prepare("INSERT INTO blacklist (kind, value, reason, created_at, group_jid) VALUES ('phone', '97400000003', 'repeat spam', ?, NULL)").run(at);
  db.prepare("INSERT INTO events (application_id, at, actor, action, detail) VALUES (3, '2026-12-02T08:00:00.000Z', 'bot', 'requested', 'Blacklisted phone number. Rejected without a message. Source: event.')").run();
  db.prepare("INSERT INTO outbox (kind, to_jid, body, application_id, created_at, not_before) VALUES ('intro', '1@lid', 'Intro', 1, ?, NULL)").run(at);
  db.prepare("INSERT INTO outbox (kind, to_jid, body, application_id, created_at, sent_at, attempts) VALUES ('received', '2@lid', 'Thanks', 2, ?, ?, 1)").run(at, at);
  db.prepare("INSERT INTO meta (key, value) VALUES ('timing', ?), ('alert_url', 'https://ntfy.example/x'), ('warmup_enabled', '1')").run(
    '{"introDelaySec":{"min":20,"max":90},"quietMin":{"min":2,"max":4},"gapSec":{"min":20,"max":90},"reminderAfterHours":24,"reminderCount":1,"replyDeadlineHours":72,"maxPerDay":60}',
  );
}

type Snapshot = Record<string, { columns: string[]; rows: unknown[] }>;

function snapshot(db: Database.Database, columnsOf?: Snapshot): Snapshot {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  const out: Snapshot = {};
  for (const table of tables) {
    if (columnsOf && !columnsOf[table]) continue; // a new table
    const columns = columnsOf?.[table]?.columns ?? (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    const rows = db.prepare(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM ${table} ORDER BY rowid`).all();
    out[table] = { columns, rows: table === "meta" ? (rows as { key: string }[]).filter((r) => r.key !== "schema_version") : rows };
  }
  return out;
}

describe("anti-ban migrations keep existing data unchanged", () => {
  it("every old table, column and row is the same after migrating", () => {
    const db = atSchema6();
    fill(db);
    const before = snapshot(db);
    migrate(db);
    // The old login sessions are the one table that goes (018: no sign-in any more).
    delete before.sessions;
    const after = snapshot(db, before);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const table of Object.keys(before)) expect(after[table], table).toEqual(before[table]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("only adds: new columns are filled in (outbox cold, blacklist counts), and the new table is empty", () => {
    const db = atSchema6();
    fill(db);
    migrate(db);
    expect(db.prepare("SELECT kind, cold FROM outbox ORDER BY id").all()).toEqual([
      { kind: "intro", cold: 1 },
      { kind: "received", cold: 0 },
    ]);
    // 008: a new, empty table for approvals and rejections waiting their turn.
    expect(db.prepare("SELECT COUNT(*) AS n FROM group_ops").get()).toEqual({ n: 0 });
    // 011: no opener sent yet, no contacts, no new kinds.
    expect(db.prepare("SELECT COUNT(*) AS n FROM applications WHERE opener_sent_at IS NOT NULL").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM contacts").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE purpose IS NOT NULL").get()).toEqual({ n: 0 });
    // 010: nothing existing is cancelled.
    expect(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE cancelled_at IS NOT NULL").get()).toEqual({ n: 0 });
    // 009: blacklist counts filled in from the history already there.
    expect(db.prepare("SELECT value, hits, last_hit_at FROM blacklist ORDER BY id").all()).toEqual([
      { value: "97400000099", hits: 0, last_hit_at: null },
      { value: "97400000003", hits: 1, last_hit_at: "2026-12-02T08:00:00.000Z" },
    ]);
  });
});
