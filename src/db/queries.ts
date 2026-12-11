// All SQL lives here. Every query uses ? parameters: applicant text never
// becomes part of an SQL string.
import { findMatch, type BlacklistEntry, type BlacklistKind } from "../core/blacklist.ts";
import { canTransition, isFinal, OPEN_STATES, STATES, type Actor, type State } from "../core/states.ts";
import type { DB } from "./connection.ts";

export type Clock = () => Date;

export interface Application {
  id: number;
  groupJid: string;
  requesterJid: string;
  phone: string | null;
  state: State;
  requestedAt: string;
  introSentAt: string | null;
  reminderSentAt: string | null;
  repliedAt: string | null;
  decidedAt: string | null;
  decidedBy: Actor | null;
  name: string | null;
  andrewId: string | null;
  gradYear: number | null;
  rawReply: string | null;
  reaskCount: number;
  note: string | null;
  /** Why the AI agent (or a user) marked it "Needs a human". */
  humanReason: string | null;
}

export interface AppEvent {
  id: number;
  applicationId: number | null;
  at: string;
  actor: Actor;
  action: string;
  detail: string | null;
}

export type OutboxKind = "intro" | "reminder" | "reask" | "received" | "summary";

export interface OutboxMessage {
  id: number;
  kind: OutboxKind;
  toJid: string;
  body: string;
  applicationId: number | null;
  createdAt: string;
  sentAt: string | null;
  attempts: number;
  lastError: string | null;
}

/** Fields that can be changed without a state change. */
export type ApplicationUpdate = Partial<
  Pick<Application, "phone" | "introSentAt" | "reminderSentAt" | "repliedAt" | "name" | "andrewId" | "gradYear" | "rawReply" | "reaskCount" | "note" | "humanReason">
>;

export class TransitionError extends Error {
  override name = "TransitionError";
}

const COLUMNS: Record<keyof ApplicationUpdate, string> = {
  phone: "phone",
  introSentAt: "intro_sent_at",
  reminderSentAt: "reminder_sent_at",
  repliedAt: "replied_at",
  name: "name",
  andrewId: "andrew_id",
  gradYear: "grad_year",
  rawReply: "raw_reply",
  reaskCount: "reask_count",
  note: "note",
  humanReason: "human_reason",
};

/** Stands in for the WhatsApp ID after a retention wipe (the column can't be empty). */
export const WIPED = "wiped";

const OPEN_LIST = OPEN_STATES.map((s) => `'${s}'`).join(",");

type Row = Record<string, unknown>;

function toApplication(r: Row): Application {
  return {
    id: r.id as number,
    groupJid: r.group_jid as string,
    requesterJid: r.requester_jid as string,
    phone: (r.phone as string | null) ?? null,
    state: r.state as State,
    requestedAt: r.requested_at as string,
    introSentAt: (r.intro_sent_at as string | null) ?? null,
    reminderSentAt: (r.reminder_sent_at as string | null) ?? null,
    repliedAt: (r.replied_at as string | null) ?? null,
    decidedAt: (r.decided_at as string | null) ?? null,
    decidedBy: (r.decided_by as Actor | null) ?? null,
    name: (r.name as string | null) ?? null,
    andrewId: (r.andrew_id as string | null) ?? null,
    gradYear: (r.grad_year as number | null) ?? null,
    rawReply: (r.raw_reply as string | null) ?? null,
    reaskCount: r.reask_count as number,
    note: (r.note as string | null) ?? null,
    humanReason: (r.human_reason as string | null) ?? null,
  };
}

function toEvent(r: Row): AppEvent {
  return {
    id: r.id as number,
    applicationId: (r.application_id as number | null) ?? null,
    at: r.at as string,
    actor: r.actor as Actor,
    action: r.action as string,
    detail: (r.detail as string | null) ?? null,
  };
}

function toOutbox(r: Row): OutboxMessage {
  return {
    id: r.id as number,
    kind: r.kind as OutboxKind,
    toJid: r.to_jid as string,
    body: r.body as string,
    applicationId: (r.application_id as number | null) ?? null,
    createdAt: r.created_at as string,
    sentAt: (r.sent_at as string | null) ?? null,
    attempts: r.attempts as number,
    lastError: (r.last_error as string | null) ?? null,
  };
}

function toBlacklist(r: Row): BlacklistEntry {
  return {
    id: r.id as number,
    kind: r.kind as BlacklistKind,
    value: r.value as string,
    reason: (r.reason as string | null) ?? null,
    createdAt: r.created_at as string,
  };
}

export class Repo {
  readonly db: DB;
  readonly now: Clock;

  constructor(db: DB, now: Clock = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  // ── Applications ─────────────────────────────────────────────────────────

  createApplication(input: {
    groupJid: string;
    requesterJid: string;
    phone?: string | null | undefined;
    state: "WAITING_REPLY" | "REJECTED";
    actor: Actor;
    detail?: string;
  }): Application {
    return this.db.transaction(() => {
      const now = this.nowIso();
      const final = isFinal(input.state);
      const result = this.db
        .prepare(
          `INSERT INTO applications (group_jid, requester_jid, phone, state, requested_at, decided_at, decided_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.groupJid, input.requesterJid, input.phone ?? null, input.state, now, final ? now : null, final ? input.actor : null);
      const id = Number(result.lastInsertRowid);
      this.addEvent(id, input.actor, "requested", input.detail ?? `New request, state ${input.state}`);
      return this.getApplication(id)!;
    })();
  }

  getApplication(id: number): Application | undefined {
    const row = this.db.prepare("SELECT * FROM applications WHERE id = ?").get(id) as Row | undefined;
    return row ? toApplication(row) : undefined;
  }

  /** The open application of a person, matched on any of their JIDs or their phone number. */
  findOpenApplication(jids: readonly (string | null | undefined)[], phone?: string | null): Application | undefined {
    const list = jids.filter((j): j is string => !!j);
    if (list.length === 0 && !phone) return undefined;
    const placeholders = list.map(() => "?").join(",") || "NULL";
    const row = this.db
      .prepare(
        `SELECT * FROM applications
         WHERE state IN (${OPEN_LIST}) AND (requester_jid IN (${placeholders}) OR (? IS NOT NULL AND phone = ?))
         ORDER BY id LIMIT 1`,
      )
      .get(...list, phone ?? null, phone ?? null) as Row | undefined;
    return row ? toApplication(row) : undefined;
  }

  listApplications(state?: State, limit = 500): Application[] {
    const rows = state
      ? this.db.prepare("SELECT * FROM applications WHERE state = ? ORDER BY requested_at DESC, id DESC LIMIT ?").all(state, limit)
      : this.db.prepare("SELECT * FROM applications ORDER BY requested_at DESC, id DESC LIMIT ?").all(limit);
    return (rows as Row[]).map(toApplication);
  }

  listOpenApplications(): Application[] {
    return (this.db.prepare(`SELECT * FROM applications WHERE state IN (${OPEN_LIST}) ORDER BY id`).all() as Row[]).map(toApplication);
  }

  countByState(): Record<State, number> {
    const counts = Object.fromEntries(STATES.map((s) => [s, 0])) as Record<State, number>;
    for (const r of this.db.prepare("SELECT state, COUNT(*) AS n FROM applications GROUP BY state").all() as { state: State; n: number }[]) {
      counts[r.state] = r.n;
    }
    return counts;
  }

  countRequestedSince(iso: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM applications WHERE requested_at > ?").get(iso) as { n: number }).n;
  }

  updateApplication(id: number, fields: ApplicationUpdate): void {
    const keys = (Object.keys(fields) as (keyof ApplicationUpdate)[]).filter((k) => fields[k] !== undefined);
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${COLUMNS[k]} = ?`).join(", ");
    this.db.prepare(`UPDATE applications SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k] ?? null), id);
  }

  /**
   * Move an application to a new state, if the state machine allows it, and log an event.
   * Throws TransitionError if not allowed (or if the state changed in the meantime).
   */
  transition(
    id: number,
    to: State,
    opts: { actor: Actor; action: string; detail?: string | null; fields?: ApplicationUpdate },
  ): Application {
    return this.db.transaction(() => {
      const app = this.getApplication(id);
      if (!app) throw new TransitionError(`Application ${id} does not exist`);
      if (!canTransition(app.state, to)) {
        throw new TransitionError(`Application ${id} is ${app.state}; it cannot become ${to}`);
      }
      if (opts.fields) this.updateApplication(id, opts.fields);
      const now = this.nowIso();
      const final = isFinal(to);
      const result = this.db
        .prepare("UPDATE applications SET state = ?, decided_at = ?, decided_by = ? WHERE id = ? AND state = ?")
        .run(to, final ? now : null, final ? opts.actor : null, id, app.state);
      if (result.changes !== 1) throw new TransitionError(`Application ${id} changed while updating`);
      this.addEvent(id, opts.actor, opts.action, opts.detail ?? `${app.state} -> ${to}`);
      return this.getApplication(id)!;
    })();
  }

  /**
   * Retention: for closed applications (rejected, expired, cancelled) decided before the cutoff,
   * remove everything personal: name, Andrew ID, year, raw reply, phone, WhatsApp ID and note,
   * plus the free-text details of their events (which can hold notes or phone numbers).
   * The row keeps its state and dates for counts. The blacklist keeps its own copy.
   * Returns how many applications were wiped.
   */
  wipeClosedBefore(cutoffIso: string): number {
    return this.db.transaction(() => {
      const ids = (
        this.db
          .prepare(
            `SELECT id FROM applications
             WHERE state IN ('REJECTED','EXPIRED','CANCELLED') AND decided_at < ? AND requester_jid != ?`,
          )
          .all(cutoffIso, WIPED) as { id: number }[]
      ).map((r) => r.id);
      const wipeApp = this.db.prepare(
        `UPDATE applications SET name = NULL, andrew_id = NULL, grad_year = NULL, raw_reply = NULL,
           phone = NULL, requester_jid = ?, note = NULL, human_reason = NULL WHERE id = ?`,
      );
      const wipeEvents = this.db.prepare("UPDATE events SET detail = NULL WHERE application_id = ?");
      for (const id of ids) {
        wipeApp.run(WIPED, id);
        wipeEvents.run(id);
      }
      return ids.length;
    })();
  }

  // ── Events ───────────────────────────────────────────────────────────────

  addEvent(applicationId: number | null, actor: Actor, action: string, detail?: string | null): void {
    this.db
      .prepare("INSERT INTO events (application_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)")
      .run(applicationId, this.nowIso(), actor, action, detail ?? null);
  }

  listEvents(applicationId: number): AppEvent[] {
    return (this.db.prepare("SELECT * FROM events WHERE application_id = ? ORDER BY id").all(applicationId) as Row[]).map(toEvent);
  }

  // ── Blacklist ────────────────────────────────────────────────────────────

  listBlacklist(): BlacklistEntry[] {
    return (this.db.prepare("SELECT * FROM blacklist ORDER BY created_at DESC, id DESC").all() as Row[]).map(toBlacklist);
  }

  getBlacklistEntry(id: number): BlacklistEntry | undefined {
    const row = this.db.prepare("SELECT * FROM blacklist WHERE id = ?").get(id) as Row | undefined;
    return row ? toBlacklist(row) : undefined;
  }

  /** Add an entry (value must already be normalized). Returns false if it was already there. */
  addBlacklist(kind: BlacklistKind, value: string, reason: string | null): boolean {
    const result = this.db
      .prepare("INSERT INTO blacklist (kind, value, reason, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (kind, value) DO NOTHING")
      .run(kind, value, reason, this.nowIso());
    return result.changes === 1;
  }

  removeBlacklist(id: number): boolean {
    return this.db.prepare("DELETE FROM blacklist WHERE id = ?").run(id).changes === 1;
  }

  findBlacklisted(who: { phone?: string | null | undefined; andrewId?: string | null | undefined }): BlacklistEntry | undefined {
    return findMatch(this.listBlacklist(), who);
  }

  // ── Outbox ───────────────────────────────────────────────────────────────

  enqueue(msg: { kind: OutboxKind; toJid: string; body: string; applicationId: number | null }): number {
    const result = this.db
      .prepare("INSERT INTO outbox (kind, to_jid, body, application_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(msg.kind, msg.toJid, msg.body, msg.applicationId, this.nowIso());
    return Number(result.lastInsertRowid);
  }

  /** Oldest message not yet sent that hasn't failed too often. */
  nextUnsent(maxAttempts: number): OutboxMessage | undefined {
    const row = this.db.prepare("SELECT * FROM outbox WHERE sent_at IS NULL AND attempts < ? ORDER BY id LIMIT 1").get(maxAttempts) as
      | Row
      | undefined;
    return row ? toOutbox(row) : undefined;
  }

  getOutbox(id: number): OutboxMessage | undefined {
    const row = this.db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as Row | undefined;
    return row ? toOutbox(row) : undefined;
  }

  markSent(id: number): void {
    this.db.prepare("UPDATE outbox SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?").run(this.nowIso(), id);
  }

  markFailed(id: number, error: string): void {
    this.db.prepare("UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?").run(error.slice(0, 500), id);
  }

  deleteOutbox(id: number): void {
    this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
  }

  countSentSince(iso: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE sent_at >= ?").get(iso) as { n: number }).n;
  }

  countUnsent(maxAttempts: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL AND attempts < ?").get(maxAttempts) as { n: number }).n;
  }

  countFailed(maxAttempts: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL AND attempts >= ?").get(maxAttempts) as { n: number }).n;
  }

  hasUnsent(applicationId: number, kind: OutboxKind): boolean {
    return !!this.db.prepare("SELECT 1 FROM outbox WHERE application_id = ? AND kind = ? AND sent_at IS NULL").get(applicationId, kind);
  }

  // ── Sessions (dashboard logins) ──────────────────────────────────────────

  createSession(tokenHash: string, role: "user" | "agent", expiresAt: string): void {
    this.db.prepare("INSERT INTO sessions (token_hash, role, created_at, expires_at) VALUES (?, ?, ?, ?)").run(tokenHash, role, this.nowIso(), expiresAt);
  }

  /** The role of a valid (not expired) session, or undefined. */
  findSession(tokenHash: string): "user" | "agent" | undefined {
    const row = this.db.prepare("SELECT role FROM sessions WHERE token_hash = ? AND expires_at > ?").get(tokenHash, this.nowIso()) as
      | { role: "user" | "agent" }
      | undefined;
    return row?.role;
  }

  deleteSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  deleteExpiredSessions(): number {
    return this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(this.nowIso()).changes;
  }

  // ── Meta ─────────────────────────────────────────────────────────────────

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }
}
