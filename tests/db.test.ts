import Database from "better-sqlite3";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate, openDb } from "../src/db/connection.ts";
import { Repo, TransitionError, WIPED } from "../src/db/queries.ts";

function setup(start = "2026-12-01T00:00:00.000Z") {
  let now = new Date(start);
  const repo = new Repo(openDb(":memory:"), () => now);
  const advance = (ms: number) => (now = new Date(now.getTime() + ms));
  return { repo, advance };
}

const G = "120363000000000000@g.us";

describe("migrations", () => {
  it("applies once and records the version", () => {
    const { repo } = setup();
    const latest = repo.getMeta("schema_version");
    expect(Number(latest)).toBeGreaterThanOrEqual(4);
    expect(migrate(repo.db)).toBe(Number(latest)); // second run does nothing
  });

  it("applies new numbered files in order, skipping ones already applied", () => {
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    writeFileSync(join(dir, "001_a.sql"), "CREATE TABLE a (x INTEGER);");
    const db = new Database(":memory:");
    expect(migrate(db, dir)).toBe(1);
    writeFileSync(join(dir, "002_b.sql"), "CREATE TABLE b (y INTEGER);");
    expect(migrate(db, dir)).toBe(2); // would fail on "table a already exists" if 001 ran again
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('a','b') ORDER BY name").all()).toEqual([{ name: "a" }, { name: "b" }]);
  });
});

describe("applications", () => {
  it("creates an application with a 'requested' event", () => {
    const { repo } = setup();
    const app = repo.createApplication({ groupJid: G, requesterJid: "111@lid", phone: "97411111111", state: "WAITING_REPLY", actor: "bot" });
    expect(app.state).toBe("WAITING_REPLY");
    expect(app.requestedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(repo.listEvents(app.id).map((e) => e.action)).toEqual(["requested"]);
  });

  it("allows only one open application per person", () => {
    const { repo } = setup();
    repo.createApplication({ groupJid: G, requesterJid: "111@lid", state: "WAITING_REPLY", actor: "bot" });
    expect(() => repo.createApplication({ groupJid: G, requesterJid: "111@lid", state: "WAITING_REPLY", actor: "bot" })).toThrow(/UNIQUE/);
  });

  it("allows a new application after the old one is closed", () => {
    const { repo } = setup();
    const first = repo.createApplication({ groupJid: G, requesterJid: "111@lid", state: "WAITING_REPLY", actor: "bot" });
    repo.transition(first.id, "EXPIRED", { actor: "bot", action: "expired" });
    const second = repo.createApplication({ groupJid: G, requesterJid: "111@lid", state: "WAITING_REPLY", actor: "bot" });
    expect(second.id).not.toBe(first.id);
  });

  it("finds the open application by LID, phone JID or phone number", () => {
    const { repo } = setup();
    const app = repo.createApplication({ groupJid: G, requesterJid: "111@lid", phone: "97411111111", state: "WAITING_REPLY", actor: "bot" });
    expect(repo.findOpenApplication(["111@lid"])?.id).toBe(app.id);
    expect(repo.findOpenApplication(["97411111111@s.whatsapp.net"], "97411111111")?.id).toBe(app.id);
    expect(repo.findOpenApplication(["999@lid"], "97400000000")).toBeUndefined();
    expect(repo.findOpenApplication([], null)).toBeUndefined();
  });

  it("transitions, sets decided_at/by on final states, and logs events", () => {
    const { repo, advance } = setup();
    const app = repo.createApplication({ groupJid: G, requesterJid: "111@lid", state: "WAITING_REPLY", actor: "bot" });
    advance(60_000);
    const reviewed = repo.transition(app.id, "NEEDS_REVIEW", { actor: "bot", action: "replied", fields: { name: "Ahmed" } });
    expect(reviewed.name).toBe("Ahmed");
    expect(reviewed.decidedAt).toBeNull();
    const approved = repo.transition(app.id, "APPROVED", { actor: "agent", action: "approved", detail: "Directory match" });
    expect(approved.decidedBy).toBe("agent");
    expect(approved.decidedAt).toBe("2026-12-01T00:01:00.000Z");
    expect(repo.listEvents(app.id).map((e) => [e.actor, e.action])).toEqual([
      ["bot", "requested"],
      ["bot", "replied"],
      ["agent", "approved"],
    ]);
  });

  it("refuses forbidden transitions and changes nothing", () => {
    const { repo } = setup();
    const app = repo.createApplication({ groupJid: G, requesterJid: "111@lid", state: "WAITING_REPLY", actor: "bot" });
    expect(() => repo.transition(app.id, "NEEDS_HUMAN", { actor: "user", action: "flagged", fields: { note: "x" } })).toThrow(TransitionError);
    expect(repo.getApplication(app.id)?.state).toBe("WAITING_REPLY");
    expect(repo.getApplication(app.id)?.note).toBeNull();
  });

  it("counts per state", () => {
    const { repo } = setup();
    repo.createApplication({ groupJid: G, requesterJid: "1@lid", state: "WAITING_REPLY", actor: "bot" });
    repo.createApplication({ groupJid: G, requesterJid: "2@lid", state: "REJECTED", actor: "bot" });
    expect(repo.countByState()).toMatchObject({ WAITING_REPLY: 1, REJECTED: 1, APPROVED: 0 });
  });

  it("stores applicant text as data, even if it looks like SQL", () => {
    const { repo } = setup();
    const app = repo.createApplication({ groupJid: G, requesterJid: "1@lid", state: "WAITING_REPLY", actor: "bot" });
    const evil = "Robert'); DROP TABLE applications;--";
    repo.updateApplication(app.id, { name: evil, rawReply: evil });
    expect(repo.getApplication(app.id)?.name).toBe(evil);
  });

  it("wipes everything personal of old closed applications only", () => {
    const { repo, advance } = setup();
    const closed = repo.createApplication({ groupJid: G, requesterJid: "1@lid", phone: "97411111111", state: "WAITING_REPLY", actor: "bot" });
    repo.transition(closed.id, "NEEDS_REVIEW", { actor: "bot", action: "replied", fields: { name: "A", andrewId: "aa", gradYear: 2027, rawReply: "raw" } });
    repo.transition(closed.id, "REJECTED", { actor: "user", action: "rejected", detail: "note about 97411111111", fields: { note: "secret note" } });
    repo.addBlacklist("phone", "97411111111", "spam");
    const approved = repo.createApplication({ groupJid: G, requesterJid: "2@lid", phone: "97422222222", state: "WAITING_REPLY", actor: "bot" });
    repo.transition(approved.id, "NEEDS_REVIEW", { actor: "bot", action: "replied", fields: { name: "B" } });
    repo.transition(approved.id, "APPROVED", { actor: "user", action: "approved" });
    advance(31 * 86_400_000);
    const cutoff = new Date(repo.now().getTime() - 30 * 86_400_000).toISOString();
    expect(repo.wipeClosedBefore(cutoff)).toBe(1);
    expect(repo.wipeClosedBefore(cutoff)).toBe(0); // nothing left to wipe
    expect(repo.getApplication(closed.id)).toMatchObject({
      name: null, andrewId: null, gradYear: null, rawReply: null, phone: null, note: null, requesterJid: WIPED, state: "REJECTED",
    });
    expect(repo.getApplication(closed.id)?.decidedAt).not.toBeNull();
    const events = repo.listEvents(closed.id);
    expect(events.map((e) => e.action)).toEqual(["requested", "replied", "rejected"]); // history kept
    expect(events.every((e) => e.detail === null)).toBe(true); // free text gone
    expect(repo.findBlacklisted({ phone: "97411111111" })?.reason).toBe("spam"); // blacklist keeps its copy
    expect(repo.getApplication(approved.id)).toMatchObject({ name: "B", phone: "97422222222" });
  });
});

describe("blacklist table", () => {
  it("adds, ignores duplicates, finds and removes", () => {
    const { repo } = setup();
    expect(repo.addBlacklist("phone", "97411111111", "spam")).toBe(true);
    expect(repo.addBlacklist("phone", "97411111111", "again")).toBe(false);
    expect(repo.findBlacklisted({ phone: "97411111111" })?.reason).toBe("spam");
    const entry = repo.listBlacklist()[0]!;
    expect(repo.removeBlacklist(entry.id)).toBe(true);
    expect(repo.findBlacklisted({ phone: "97411111111" })).toBeUndefined();
  });

  it("refuses unknown kinds at the database level", () => {
    const { repo } = setup();
    expect(() => repo.db.prepare("INSERT INTO blacklist (kind, value, created_at) VALUES ('email', 'x', 'now')").run()).toThrow(/CHECK/);
  });
});

describe("outbox table", () => {
  it("returns the oldest unsent message and tracks attempts", () => {
    const { repo } = setup();
    const a = repo.enqueue({ kind: "intro", toJid: "1@lid", body: "hi", applicationId: null });
    repo.enqueue({ kind: "intro", toJid: "2@lid", body: "hi", applicationId: null });
    expect(repo.nextUnsent(5)?.id).toBe(a);
    repo.markFailed(a, "boom");
    expect(repo.getOutbox(a)).toMatchObject({ attempts: 1, lastError: "boom", sentAt: null });
    repo.markSent(a);
    expect(repo.nextUnsent(5)?.toJid).toBe("2@lid");
    expect(repo.countSentSince("2026-12-01T00:00:00.000Z")).toBe(1);
  });
});

describe("migration 002 on existing data", () => {
  it("renames FLAGGED to NEEDS_HUMAN and mo/claude to user/agent, keeping everything else", async () => {
    const { copyFileSync, mkdtempSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "db", "migrations");
    // A database as it was before M10: only migration 001.
    const only001 = mkdtempSync(join(tmpdir(), "mig1-"));
    copyFileSync(join(migrations, "001_init.sql"), join(only001, "001_init.sql"));
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    migrate(db, only001);
    db.exec(`
      INSERT INTO applications (id, group_jid, requester_jid, state, requested_at, decided_by, note, name)
        VALUES (1, 'g@g.us', 'a@lid', 'FLAGGED', '2026-12-01T00:00:00.000Z', NULL, 'not in directory', 'Ahmed'),
               (2, 'g@g.us', 'b@lid', 'APPROVED', '2026-12-01T00:00:00.000Z', 'claude', NULL, NULL),
               (3, 'g@g.us', 'c@lid', 'REJECTED', '2026-12-01T00:00:00.000Z', 'mo', NULL, NULL);
      INSERT INTO events (application_id, at, actor, action, detail) VALUES
        (1, 'x', 'claude', 'flagged', 'not in directory'), (3, 'x', 'mo', 'rejected', NULL), (NULL, 'x', 'mo', 'blacklist_add', NULL);
      INSERT INTO outbox (kind, to_jid, body, application_id, created_at, sent_at) VALUES ('intro', 'a@lid', 'hi', 1, 'x', 'y');
    `);
    expect(migrate(db)).toBeGreaterThanOrEqual(2);
    const apps = db.prepare("SELECT id, state, decided_by, human_reason, name FROM applications ORDER BY id").all();
    expect(apps).toEqual([
      { id: 1, state: "NEEDS_HUMAN", decided_by: null, human_reason: "not in directory", name: "Ahmed" },
      { id: 2, state: "APPROVED", decided_by: "agent", human_reason: null, name: null },
      { id: 3, state: "REJECTED", decided_by: "user", human_reason: null, name: null },
    ]);
    expect(db.prepare("SELECT actor, action FROM events ORDER BY id").all()).toEqual([
      { actor: "agent", action: "needs_human" },
      { actor: "user", action: "rejected" },
      { actor: "user", action: "blacklist_add" },
    ]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM outbox").get()).toEqual({ n: 1 });
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1); // switched back on
    // The one-open-application rule still holds for the renamed state.
    expect(() => db.prepare("INSERT INTO applications (group_jid, requester_jid, state, requested_at) VALUES ('g@g.us', 'a@lid', 'WAITING_REPLY', 'x')").run()).toThrow(/UNIQUE/);
  });
});
