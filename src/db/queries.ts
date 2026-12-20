// All SQL lives here. Every query uses ? parameters: applicant text never
// becomes part of an SQL string.
import { findMatch, type BlacklistEntry, type BlacklistKind } from "../core/blacklist.ts";
import { canTransition, isFinal, OPEN_STATES, STATES, type Actor, type State } from "../core/states.ts";
import { isColdMessage } from "../core/sending.ts";
import { createHash } from "node:crypto";
import type { DB } from "./connection.ts";

export type Clock = () => Date;

export type AnswerValue = string | number;
/** Where an answer came from: a message from the applicant, or an edit on the dashboard. */
export type AnswerSource = { from: "message"; at: string } | { from: "edit"; actor: "user" | "agent"; at: string };

export interface StoredMessage {
  id: number;
  applicationId: number;
  direction: "in" | "out";
  text: string;
  at: string;
}

export interface FieldEdit {
  id: number;
  applicationId: number;
  fieldId: string;
  fieldLabel: string;
  oldValue: string | null;
  newValue: string | null;
  actor: "user" | "agent";
  at: string;
}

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
  /** Answers to the form fields, by field id. */
  answers: Record<string, AnswerValue>;
  answerSources: Record<string, AnswerSource>;
  quietUntil: string | null;
  reminderCount: number;
  /** When it entered its current state ("waiting since" on the list). */
  stateSince: string;
  /** When the short opener went out (first contact with someone who hadn't written). */
  openerSentAt: string | null;
}

/** Someone who wrote to the bot without a join request: who and when, never what. */
export interface Contact {
  id: number;
  jid: string;
  altJid: string | null;
  phone: string | null;
  firstAt: string;
  lastAt: string;
  nudgedAt: string | null;
}

/** An application whose WhatsApp chat label needs updating. */
export interface ChatLabelJob {
  id: number;
  state: State;
  requesterJid: string;
  /** The label on the chat now, as the bot last set it (NULL: none). */
  label: string | null;
  failures: number;
}

export interface AppEvent {
  id: number;
  applicationId: number | null;
  at: string;
  actor: Actor;
  action: string;
  detail: string | null;
}

export type OutboxKind =
  | "intro"
  | "reminder"
  | "reask"
  | "received"
  | "summary"
  | "message"
  | "approved"
  | "rejected"
  | "expired"
  | "also_received"
  | "alert"
  /** The short first message to someone who asked to join but hasn't written. */
  | "opener"
  /** The intro with the form, sent as a reply once they wrote. */
  | "form"
  /** The one reply to someone who wrote without a join request. */
  | "nudge";

/**
 * The outbox table only allows its original kinds (SQLite can't change that rule
 * without rebuilding the table). Newer kinds are stored as the nearest original
 * kind, with the real kind in the purpose column.
 */
const STORED_KIND: Partial<Record<OutboxKind, OutboxKind>> = { opener: "reask", form: "intro", nudge: "message" };
/** The real kind of an outbox row, in SQL. */
const KIND_SQL = "COALESCE(purpose, kind)";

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
  /** Cold: the bot reaches out first (long gaps). Warm: a reply to someone who wrote (goes first). */
  cold: boolean;
  notBefore: string | null;
  /** Set when the message was cancelled (it will not be sent). */
  cancelledAt: string | null;
}

/** An approve or reject waiting for its turn in WhatsApp. */
export interface GroupOp {
  id: number;
  applicationId: number;
  groupJid: string;
  requesterJid: string;
  action: "approve" | "reject";
  /** The state to move to once WhatsApp confirms; null when the application was already decided. */
  targetState: State | null;
  actor: Actor;
  eventAction: string;
  detail: string | null;
  note: string | null;
  message: string | null;
  createdAt: string;
  notBefore: string | null;
  attempts: number;
  lastError: string | null;
}

export type NewGroupOp = Omit<GroupOp, "id" | "createdAt" | "attempts" | "lastError">;

function toGroupOp(r: Row): GroupOp {
  return {
    id: r.id as number,
    applicationId: r.application_id as number,
    groupJid: r.group_jid as string,
    requesterJid: r.requester_jid as string,
    action: r.action as "approve" | "reject",
    targetState: (r.target_state as State | null) ?? null,
    actor: r.actor as Actor,
    eventAction: r.event_action as string,
    detail: (r.detail as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    message: (r.message as string | null) ?? null,
    createdAt: r.created_at as string,
    notBefore: (r.not_before as string | null) ?? null,
    attempts: r.attempts as number,
    lastError: (r.last_error as string | null) ?? null,
  };
}

/** Fields that can be changed without a state change. */
export type ApplicationUpdate = Partial<
  Pick<Application, "phone" | "introSentAt" | "openerSentAt" | "reminderSentAt" | "repliedAt" | "name" | "andrewId" | "gradYear" | "rawReply" | "reaskCount" | "note" | "humanReason" | "quietUntil" | "reminderCount" | "answers" | "answerSources">
>;

export class TransitionError extends Error {
  override name = "TransitionError";
}

const COLUMNS: Record<keyof ApplicationUpdate, string> = {
  phone: "phone",
  introSentAt: "intro_sent_at",
  openerSentAt: "opener_sent_at",
  reminderSentAt: "reminder_sent_at",
  repliedAt: "replied_at",
  name: "name",
  andrewId: "andrew_id",
  gradYear: "grad_year",
  rawReply: "raw_reply",
  reaskCount: "reask_count",
  note: "note",
  humanReason: "human_reason",
  quietUntil: "quiet_until",
  reminderCount: "reminder_count",
  answers: "answers",
  answerSources: "answer_sources",
};

const JSON_COLUMNS = new Set(["answers", "answerSources"]);

function parseJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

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
    answers: parseJson(r.answers, {}),
    answerSources: parseJson(r.answer_sources, {}),
    quietUntil: (r.quiet_until as string | null) ?? null,
    reminderCount: (r.reminder_count as number | null) ?? 0,
    stateSince: (r.state_since as string | null) ?? (r.requested_at as string),
    openerSentAt: (r.opener_sent_at as string | null) ?? null,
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
    kind: ((r.purpose as string | null) ?? r.kind) as OutboxKind,
    toJid: r.to_jid as string,
    body: r.body as string,
    applicationId: (r.application_id as number | null) ?? null,
    createdAt: r.created_at as string,
    sentAt: (r.sent_at as string | null) ?? null,
    attempts: r.attempts as number,
    lastError: (r.last_error as string | null) ?? null,
    cold: r.cold === 1,
    notBefore: (r.not_before as string | null) ?? null,
    cancelledAt: (r.cancelled_at as string | null) ?? null,
  };
}

function toBlacklist(r: Row): BlacklistEntry {
  return {
    id: r.id as number,
    kind: r.kind as BlacklistKind,
    value: r.value as string,
    reason: (r.reason as string | null) ?? null,
    createdAt: r.created_at as string,
    groupJid: (r.group_jid as string | null) ?? null,
    hits: (r.hits as number | null) ?? 0,
    lastHitAt: (r.last_hit_at as string | null) ?? null,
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
          `INSERT INTO applications (group_jid, requester_jid, phone, state, requested_at, decided_at, decided_by, state_since)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.groupJid, input.requesterJid, input.phone ?? null, input.state, now, final ? now : null, final ? input.actor : null, now);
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

  /** Newest first. `limit` -1 means all of them. */
  listApplications(state?: State, limit = 500): Application[] {
    const rows = state
      ? this.db.prepare("SELECT * FROM applications WHERE state = ? ORDER BY requested_at DESC, id DESC LIMIT ?").all(state, limit)
      : this.db.prepare("SELECT * FROM applications ORDER BY requested_at DESC, id DESC LIMIT ?").all(limit);
    return (rows as Row[]).map(toApplication);
  }

  /** All open applications of a person (one per group), matched on any of their JIDs or their phone. */
  findOpenApplications(jids: readonly (string | null | undefined)[], phone?: string | null): Application[] {
    const list = jids.filter((j): j is string => !!j);
    if (list.length === 0 && !phone) return [];
    const placeholders = list.map(() => "?").join(",") || "NULL";
    return (
      this.db
        .prepare(
          `SELECT * FROM applications
           WHERE state IN (${OPEN_LIST}) AND (requester_jid IN (${placeholders}) OR (? IS NOT NULL AND phone = ?))
           ORDER BY id`,
        )
        .all(...list, phone ?? null, phone ?? null) as Row[]
    ).map(toApplication);
  }

  /** WAITING_REPLY applications whose quiet period after the last message has ended. */
  listQuietDone(): Application[] {
    return (
      this.db
        .prepare("SELECT * FROM applications WHERE state = 'WAITING_REPLY' AND quiet_until IS NOT NULL AND quiet_until <= ? ORDER BY id")
        .all(this.nowIso()) as Row[]
    ).map(toApplication);
  }

  listOpenApplications(): Application[] {
    return (this.db.prepare(`SELECT * FROM applications WHERE state IN (${OPEN_LIST}) ORDER BY id`).all() as Row[]).map(toApplication);
  }

  /** Other applications (any state) with this ID. */
  othersWithAndrewId(andrewId: string, excludeId: number): { id: number; state: State }[] {
    return this.db.prepare("SELECT id, state FROM applications WHERE andrew_id = ? AND id != ? ORDER BY id").all(andrewId, excludeId) as { id: number; state: State }[];
  }

  /** Other applications (any state) from this phone number. */
  othersWithPhone(phone: string, excludeId: number): { id: number; state: State }[] {
    return this.db.prepare("SELECT id, state FROM applications WHERE phone = ? AND id != ? ORDER BY id").all(phone, excludeId) as { id: number; state: State }[];
  }

  /**
   * Applications in these states, optionally in one group, optionally matching a
   * search on the name, ID or phone. Newest first.
   */
  searchApplications(opts: { states: readonly State[]; groupJid?: string | undefined; q?: string | undefined; limit?: number }): Application[] {
    const where = [`state IN (${opts.states.map(() => "?").join(",")})`];
    const params: unknown[] = [...opts.states];
    if (opts.groupJid) {
      where.push("group_jid = ?");
      params.push(opts.groupJid);
    }
    const q = opts.q?.trim().toLowerCase();
    if (q) {
      const digits = q.replace(/[^0-9]/g, "");
      where.push(`(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(andrew_id) LIKE ? ESCAPE '\\'${digits.length >= 4 ? " OR phone LIKE ?" : ""})`);
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      params.push(like, like);
      if (digits.length >= 4) params.push(`%${digits}%`);
    }
    params.push(opts.limit ?? 500);
    return (this.db.prepare(`SELECT * FROM applications WHERE ${where.join(" AND ")} ORDER BY requested_at DESC, id DESC LIMIT ?`).all(...params) as Row[]).map(
      toApplication,
    );
  }

  /** Applications in one group, newest first (for the group filter). */
  listApplicationsInGroup(groupJid: string, state?: State, limit = 500): Application[] {
    const rows = state
      ? this.db.prepare("SELECT * FROM applications WHERE group_jid = ? AND state = ? ORDER BY requested_at DESC, id DESC LIMIT ?").all(groupJid, state, limit)
      : this.db.prepare("SELECT * FROM applications WHERE group_jid = ? ORDER BY requested_at DESC, id DESC LIMIT ?").all(groupJid, limit);
    return (rows as Row[]).map(toApplication);
  }

  /** Open applications waiting on a decision, per group. */
  waitingByGroup(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.db
      .prepare("SELECT group_jid, COUNT(*) AS n FROM applications WHERE state IN ('NEEDS_REVIEW','NEEDS_HUMAN') GROUP BY group_jid")
      .all() as { group_jid: string; n: number }[]) {
      out[r.group_jid] = r.n;
    }
    return out;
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
    const values = keys.map((k) => {
      const v = fields[k];
      return JSON_COLUMNS.has(k) ? JSON.stringify(v ?? {}) : (v ?? null);
    });
    this.db.prepare(`UPDATE applications SET ${sets} WHERE id = ?`).run(...values, id);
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
        .prepare("UPDATE applications SET state = ?, decided_at = ?, decided_by = ?, state_since = ? WHERE id = ? AND state = ?")
        .run(to, final ? now : null, final ? opts.actor : null, now, id, app.state);
      if (result.changes !== 1) throw new TransitionError(`Application ${id} changed while updating`);
      this.addEvent(id, opts.actor, opts.action, opts.detail ?? null);
      return this.getApplication(id)!;
    })();
  }

  /**
   * Retention: for closed applications (rejected, expired, cancelled) decided before the cutoff,
   * remove everything personal: name, ID, year, answers, raw reply, phone, WhatsApp ID,
   * note, the conversation, field edits, the free-text details of their events, the
   * recipient and text of their outbox messages (one still waiting is cancelled: it's
   * too late to send), and the WhatsApp ID, notes and message of their approvals and
   * rejections. The row keeps its state and dates for counts. The blacklist keeps its
   * own copy. An application whose approval or rejection is still waiting for its turn
   * in WhatsApp is left for a later day (it needs the WhatsApp ID).
   * Returns how many applications were wiped.
   */
  wipeClosedBefore(cutoffIso: string): number {
    return this.db.transaction(() => {
      const ids = (
        this.db
          .prepare(
            `SELECT id FROM applications
             WHERE state IN ('REJECTED','EXPIRED','CANCELLED') AND decided_at < ? AND requester_jid != ?
               AND NOT EXISTS (SELECT 1 FROM group_ops o WHERE o.application_id = applications.id AND o.done_at IS NULL)`,
          )
          .all(cutoffIso, WIPED) as { id: number }[]
      ).map((r) => r.id);
      const now = this.nowIso();
      const wipeOutbox = this.db.prepare(
        `UPDATE outbox SET to_jid = ?, body = '', last_error = NULL,
           cancelled_at = CASE WHEN sent_at IS NULL AND cancelled_at IS NULL THEN ? ELSE cancelled_at END
         WHERE application_id = ?`,
      );
      const wipeGroupOps = this.db.prepare("UPDATE group_ops SET requester_jid = ?, detail = NULL, note = NULL, message = NULL, last_error = NULL WHERE application_id = ?");
      const wipeApp = this.db.prepare(
        `UPDATE applications SET name = NULL, andrew_id = NULL, grad_year = NULL, raw_reply = NULL,
           phone = NULL, requester_jid = ?, note = NULL, human_reason = NULL,
           answers = NULL, answer_sources = NULL WHERE id = ?`,
      );
      // The bot's own "Blacklisted ..." note on arrival holds no personal data and says how it
      // ended (for the Summary counts), so it stays.
      const wipeEvents = this.db.prepare("UPDATE events SET detail = NULL WHERE application_id = ? AND NOT (action = 'requested' AND detail LIKE 'Blacklisted%')");
      const wipeMessages = this.db.prepare("DELETE FROM messages WHERE application_id = ?");
      const wipeEdits = this.db.prepare("DELETE FROM field_edits WHERE application_id = ?");
      for (const id of ids) {
        wipeApp.run(WIPED, id);
        wipeEvents.run(id);
        wipeMessages.run(id);
        wipeEdits.run(id);
        wipeOutbox.run(WIPED, now, id);
        wipeGroupOps.run(WIPED, id);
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
  /** groupJid null = every group. One entry per value: an existing value is left as it is. */
  /** A blacklist entry just rejected someone. */
  recordBlacklistHit(id: number): void {
    this.db.prepare("UPDATE blacklist SET hits = hits + 1, last_hit_at = ? WHERE id = ?").run(this.nowIso(), id);
  }

  addBlacklist(kind: BlacklistKind, value: string, reason: string | null, groupJid: string | null = null): boolean {
    const result = this.db
      .prepare("INSERT INTO blacklist (kind, value, reason, created_at, group_jid) VALUES (?, ?, ?, ?, ?) ON CONFLICT (kind, value) DO NOTHING")
      .run(kind, value, reason, this.nowIso(), groupJid);
    return result.changes === 1;
  }

  removeBlacklist(id: number): boolean {
    return this.db.prepare("DELETE FROM blacklist WHERE id = ?").run(id).changes === 1;
  }

  findBlacklisted(who: {
    phone?: string | null | undefined;
    andrewId?: string | null | undefined;
    groupJid?: string | null | undefined;
  }): BlacklistEntry | undefined {
    return findMatch(this.listBlacklist(), who);
  }

  // ── Outbox ───────────────────────────────────────────────────────────────

  enqueue(msg: { kind: OutboxKind; toJid: string; body: string; applicationId: number | null; notBefore?: string | null }): number {
    const hasWritten =
      msg.applicationId !== null &&
      !!this.db.prepare("SELECT 1 FROM messages WHERE application_id = ? AND direction = 'in' LIMIT 1").get(msg.applicationId);
    const cold = isColdMessage(msg.kind, hasWritten) ? 1 : 0;
    // New kinds are stored as the nearest kind the table allows, plus their purpose.
    const stored = STORED_KIND[msg.kind] ?? msg.kind;
    const purpose = STORED_KIND[msg.kind] ? msg.kind : null;
    const result = this.db
      .prepare("INSERT INTO outbox (kind, to_jid, body, application_id, created_at, not_before, cold, purpose) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(stored, msg.toJid, msg.body, msg.applicationId, this.nowIso(), msg.notBefore ?? null, cold, purpose);
    return Number(result.lastInsertRowid);
  }

  /**
   * The next message ready to send (not before its time, not failed too often):
   * warm messages first (only if `allowWarm`), then cold ones (only if `allowCold`), oldest first.
   */
  nextUnsent(maxAttempts: number, allowCold = true, allowWarm = true, allowOpeners = true): OutboxMessage | undefined {
    if (!allowCold && !allowWarm) return undefined;
    const only = (!allowCold ? " AND cold = 0" : !allowWarm ? " AND cold = 1" : "") + (allowOpeners ? "" : ` AND ${KIND_SQL} != 'opener'`);
    const row = this.db
      .prepare(
        `SELECT * FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND sending_at IS NULL AND attempts < ? AND (not_before IS NULL OR not_before <= ?)${only}
         ORDER BY cold, id LIMIT 1`,
      )
      .get(maxAttempts, this.nowIso()) as Row | undefined;
    return row ? toOutbox(row) : undefined;
  }

  /** Every message still waiting (not sent, not cancelled, not given up on), oldest first. */
  listUnsent(maxAttempts: number): OutboxMessage[] {
    return (
      this.db.prepare("SELECT * FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts < ? ORDER BY cold, id").all(maxAttempts) as Row[]
    ).map(toOutbox);
  }

  /**
   * Messages that have been due for longer than until `cutoffIso` get a fresh delay
   * (from now) instead of going out right away. Returns how many.
   */
  refreshStale(maxAttempts: number, cutoffIso: string, delayMs: (cold: boolean) => number): number {
    const rows = this.db
      .prepare(
        "SELECT id, cold FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts < ? AND COALESCE(not_before, created_at) < ?",
      )
      .all(maxAttempts, cutoffIso) as { id: number; cold: number }[];
    const update = this.db.prepare("UPDATE outbox SET not_before = ? WHERE id = ?");
    const now = this.now().getTime();
    for (const r of rows) update.run(new Date(now + delayMs(r.cold === 1)).toISOString(), r.id);
    return rows.length;
  }

  /** Cancel this application's waiting messages of these kinds. Returns how many. */
  cancelUnsentFor(applicationId: number, kinds: readonly OutboxKind[]): number {
    return this.db
      .prepare(`UPDATE outbox SET cancelled_at = ? WHERE application_id = ? AND sent_at IS NULL AND cancelled_at IS NULL AND ${KIND_SQL} IN (${kinds.map(() => "?").join(",")})`)
      .run(this.nowIso(), applicationId, ...kinds).changes;
  }

  /** The opener went out: other waiting applications of the same person count it too (one private chat). */
  markOpenerSentForPerson(requesterJid: string): void {
    this.db
      .prepare("UPDATE applications SET opener_sent_at = ? WHERE requester_jid = ? AND state = 'WAITING_REPLY' AND opener_sent_at IS NULL")
      .run(this.nowIso(), requesterJid);
  }

  // ── People who wrote without a join request ──

  /** Remember (or update) someone who wrote without a join request. */
  recordContact(c: { jid: string; altJid?: string | null | undefined; phone?: string | null | undefined }): Contact {
    const now = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO contacts (jid, alt_jid, phone, first_at, last_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (jid) DO UPDATE SET last_at = excluded.last_at, alt_jid = COALESCE(excluded.alt_jid, alt_jid), phone = COALESCE(excluded.phone, phone)`,
      )
      .run(c.jid, c.altJid ?? null, c.phone ?? null, now, now);
    return this.findContact([c.jid], undefined)!;
  }

  /** The contact matching any of these JIDs or this phone number. */
  findContact(jids: readonly (string | null | undefined)[], phone: string | null | undefined): Contact | undefined {
    const list = jids.filter((j): j is string => !!j);
    const where = [
      ...(list.length ? [`jid IN (${list.map(() => "?").join(",")})`, `alt_jid IN (${list.map(() => "?").join(",")})`] : []),
      ...(phone ? ["phone = ?"] : []),
    ];
    if (where.length === 0) return undefined;
    const row = this.db
      .prepare(`SELECT * FROM contacts WHERE ${where.join(" OR ")} ORDER BY last_at DESC LIMIT 1`)
      .get(...list, ...list, ...(phone ? [phone] : [])) as Row | undefined;
    return row
      ? {
          id: row.id as number,
          jid: row.jid as string,
          altJid: (row.alt_jid as string | null) ?? null,
          phone: (row.phone as string | null) ?? null,
          firstAt: row.first_at as string,
          lastAt: row.last_at as string,
          nudgedAt: (row.nudged_at as string | null) ?? null,
        }
      : undefined;
  }

  markNudged(contactId: number): void {
    this.db.prepare("UPDATE contacts SET nudged_at = ? WHERE id = ?").run(this.nowIso(), contactId);
  }

  /** Has this person ever had an approved application (a member already)? */
  hasApprovedApplication(jids: readonly (string | null | undefined)[], phone: string | null | undefined): boolean {
    const list = jids.filter((j): j is string => !!j);
    const where = [...(list.length ? [`requester_jid IN (${list.map(() => "?").join(",")})`] : []), ...(phone ? ["phone = ?"] : [])];
    if (where.length === 0) return false;
    return !!this.db.prepare(`SELECT 1 FROM applications WHERE state = 'APPROVED' AND (${where.join(" OR ")}) LIMIT 1`).get(...list, ...(phone ? [phone] : []));
  }

  /** Openers sent since then (to count today's). */
  countOpenersSentSince(iso: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM outbox WHERE ${KIND_SQL} = 'opener' AND sent_at >= ?`).get(iso) as { n: number }).n;
  }

  /** The latest openers sent, with when the person first wrote after (for the reply rate). */
  sentOpeners(limit = 50): { sentAt: string; repliedAt: string | null }[] {
    return this.db
      .prepare(
        `SELECT o.sent_at AS sentAt, a.replied_at AS repliedAt FROM outbox o LEFT JOIN applications a ON a.id = o.application_id
         WHERE ${KIND_SQL.replace(/purpose|kind/g, (c) => `o.${c}`)} = 'opener' AND o.sent_at IS NOT NULL ORDER BY o.sent_at DESC LIMIT ?`,
      )
      .all(limit) as { sentAt: string; repliedAt: string | null }[];
  }

  /** Cancel waiting messages of these kinds (kept, marked cancelled). Returns what was cancelled. */
  cancelUnsent(kinds: readonly OutboxKind[]): { id: number; kind: OutboxKind; applicationId: number | null }[] {
    if (kinds.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT id, ${KIND_SQL} AS kind, application_id FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND ${KIND_SQL} IN (${kinds.map(() => "?").join(",")})`)
      .all(...kinds) as { id: number; kind: OutboxKind; application_id: number | null }[];
    const update = this.db.prepare("UPDATE outbox SET cancelled_at = ? WHERE id = ?");
    for (const r of rows) update.run(this.nowIso(), r.id);
    return rows.map((r) => ({ id: r.id, kind: r.kind, applicationId: r.application_id }));
  }

  /** The earliest time a waiting warm or cold message may go (its not_before, or when it was queued). */
  earliestUnsent(maxAttempts: number, cold: boolean): string | undefined {
    const row = this.db
      .prepare("SELECT MIN(COALESCE(not_before, created_at)) AS t FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts < ? AND cold = ?")
      .get(maxAttempts, cold ? 1 : 0) as { t: string | null };
    return row.t ?? undefined;
  }

  /** Warm messages queued without a send time get one: when they were queued plus `delayMs()`. */
  scheduleWarm(maxAttempts: number, delayMs: () => number): number {
    const rows = this.db
      .prepare("SELECT id, created_at FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts < ? AND cold = 0 AND not_before IS NULL")
      .all(maxAttempts) as { id: number; created_at: string }[];
    const update = this.db.prepare("UPDATE outbox SET not_before = ? WHERE id = ?");
    for (const r of rows) update.run(new Date(new Date(r.created_at).getTime() + delayMs()).toISOString(), r.id);
    return rows.length;
  }

  /**
   * For the Done list: the history actions that say how each application ended.
   * A request rejected on arrival because of the blacklist counts as "blacklisted".
   */
  endingActions(ids: readonly number[]): Map<number, string[]> {
    const out = new Map<number, string[]>();
    if (ids.length === 0) return out;
    const rows = this.db
      .prepare(
        `SELECT application_id AS id, CASE WHEN action = 'requested' AND detail LIKE 'Blacklisted%' THEN 'blacklisted' ELSE action END AS action
         FROM events WHERE application_id IN (${ids.map(() => "?").join(",")})
           AND (action IN ('blacklisted','rejected_and_blacklisted','approved_in_whatsapp','withdrawn','request_gone','handled_in_whatsapp')
                OR (action = 'requested' AND detail LIKE 'Blacklisted%'))
         ORDER BY events.id`,
      )
      .all(...ids) as { id: number; action: string }[];
    for (const r of rows) out.set(r.id, [...(out.get(r.id) ?? []), r.action]);
    return out;
  }

  // ── Held while "Reply to messages and requests" is off ──

  holdIncoming(kind: "text" | "join", payload: string): void {
    this.db.prepare("INSERT INTO held_incoming (kind, payload, received_at) VALUES (?, ?, ?)").run(kind, payload, this.nowIso());
  }

  /** Everything held, oldest first. */
  listHeldIncoming(): { id: number; kind: "text" | "join"; payload: string; receivedAt: string }[] {
    return this.db.prepare("SELECT id, kind, payload, received_at AS receivedAt FROM held_incoming ORDER BY id").all() as {
      id: number;
      kind: "text" | "join";
      payload: string;
      receivedAt: string;
    }[];
  }

  deleteHeldIncoming(id: number): void {
    this.db.prepare("DELETE FROM held_incoming WHERE id = ?").run(id);
  }

  countHeldIncoming(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM held_incoming").get() as { n: number }).n;
  }

  /** Unsent replies (warm messages) and when each may go, for moving the ones held by the quiet hours. */
  listUnsentWarm(maxAttempts: number): { id: number; notBefore: string | null; createdAt: string }[] {
    return this.db
      .prepare("SELECT id, not_before AS notBefore, created_at AS createdAt FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts < ? AND cold = 0")
      .all(maxAttempts) as { id: number; notBefore: string | null; createdAt: string }[];
  }

  /** When the last message was sent, if ever. */
  lastSentAt(): string | undefined {
    return (this.db.prepare("SELECT MAX(sent_at) AS t FROM outbox").get() as { t: string | null }).t ?? undefined;
  }

  getOutbox(id: number): OutboxMessage | undefined {
    const row = this.db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as Row | undefined;
    return row ? toOutbox(row) : undefined;
  }

  setOutboxNotBefore(id: number, notBefore: string): void {
    this.db.prepare("UPDATE outbox SET not_before = ? WHERE id = ?").run(notBefore, id);
  }

  markSent(id: number): void {
    this.db.prepare("UPDATE outbox SET sent_at = ?, sending_at = NULL, attempts = attempts + 1, last_error = NULL WHERE id = ?").run(this.nowIso(), id);
  }

  markFailed(id: number, error: string): void {
    this.db.prepare("UPDATE outbox SET sending_at = NULL, attempts = attempts + 1, last_error = ? WHERE id = ?").run(error.slice(0, 500), id);
  }

  /**
   * Right before a message goes to WhatsApp: mark it as being sent, but only if it
   * is still waiting (not sent, not cancelled, not deleted, not already being sent).
   * False: it changed since it was picked, so it must not go.
   */
  claimSending(id: number): boolean {
    return (
      this.db
        .prepare("UPDATE outbox SET sending_at = ? WHERE id = ? AND sent_at IS NULL AND cancelled_at IS NULL AND sending_at IS NULL")
        .run(this.nowIso(), id).changes === 1
    );
  }

  /**
   * Messages left marked as being sent by a crash or restart: they may already have
   * arrived, so they are never sent again on their own. Each one is given up on
   * (it shows as failed on Status, with `error`). Returns them.
   */
  settleInterruptedSends(maxAttempts: number, error: string): OutboxMessage[] {
    return this.db.transaction(() => {
      const rows = (this.db.prepare("SELECT * FROM outbox WHERE sending_at IS NOT NULL AND sent_at IS NULL").all() as Row[]).map(toOutbox);
      const settle = this.db.prepare("UPDATE outbox SET sending_at = NULL, attempts = MAX(attempts, ?), last_error = ? WHERE id = ?");
      for (const m of rows) settle.run(maxAttempts, error.slice(0, 500), m.id);
      return rows;
    })();
  }

  /**
   * Remember an incoming WhatsApp message by its chat and WhatsApp message ID (as a
   * hash: nothing personal is stored). True the first time, false for a repeat.
   * Forgets entries older than 30 days.
   */
  markIncomingSeen(chatJid: string, waMessageId: string): boolean {
    const now = this.now();
    const key = createHash("sha256").update(`${chatJid}\n${waMessageId}`).digest("hex");
    this.db.prepare("DELETE FROM seen_incoming WHERE received_at < ?").run(new Date(now.getTime() - 30 * 86_400_000).toISOString());
    return this.db.prepare("INSERT OR IGNORE INTO seen_incoming (key, received_at) VALUES (?, ?)").run(key, now.toISOString()).changes === 1;
  }

  /** Run several writes as one: all of them happen, or none. */
  inTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  deleteOutbox(id: number): void {
    this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
  }

  countSentSince(iso: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE sent_at >= ?").get(iso) as { n: number }).n;
  }

  // ── Group operations waiting their turn ──────────────────────────────────

  addGroupOp(op: NewGroupOp): number {
    return Number(
      this.db
        .prepare(
          `INSERT INTO group_ops (application_id, group_jid, requester_jid, action, target_state, actor, event_action, detail, note, message, created_at, not_before)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(op.applicationId, op.groupJid, op.requesterJid, op.action, op.targetState, op.actor, op.eventAction, op.detail, op.note, op.message, this.nowIso(), op.notBefore)
        .lastInsertRowid,
    );
  }

  /** The oldest waiting operation that may run now. */
  nextGroupOp(): GroupOp | undefined {
    const row = this.db
      .prepare("SELECT * FROM group_ops WHERE done_at IS NULL AND (not_before IS NULL OR not_before <= ?) ORDER BY id LIMIT 1")
      .get(this.nowIso()) as Row | undefined;
    return row ? toGroupOp(row) : undefined;
  }

  /** Every operation still waiting, oldest first. */
  pendingGroupOps(): GroupOp[] {
    return (this.db.prepare("SELECT * FROM group_ops WHERE done_at IS NULL ORDER BY id").all() as Row[]).map(toGroupOp);
  }

  pendingGroupOpFor(applicationId: number): GroupOp | undefined {
    const row = this.db.prepare("SELECT * FROM group_ops WHERE done_at IS NULL AND application_id = ? ORDER BY id LIMIT 1").get(applicationId) as Row | undefined;
    return row ? toGroupOp(row) : undefined;
  }

  finishGroupOp(id: number, outcome: "done" | "failed" | "gone" | "dropped", error?: string): void {
    this.db.prepare("UPDATE group_ops SET done_at = ?, outcome = ?, last_error = ?, attempts = attempts + 1 WHERE id = ?").run(this.nowIso(), outcome, error ?? null, id);
  }

  /** Try again later (WhatsApp limited us, or it isn't connected). */
  delayGroupOp(id: number, notBefore: string, error: string): void {
    this.db.prepare("UPDATE group_ops SET not_before = ?, last_error = ?, attempts = attempts + 1 WHERE id = ?").run(notBefore, error.slice(0, 500), id);
  }

  /** Move a waiting operation to a later time without counting it as an attempt (the quiet hours). */
  rescheduleGroupOp(id: number, notBefore: string): void {
    this.db.prepare("UPDATE group_ops SET not_before = ? WHERE id = ?").run(notBefore, id);
  }

  /** This application's messages still waiting to be sent (not given up on). */
  pendingForApplication(applicationId: number, maxAttempts: number): { kind: OutboxKind; sendAfter: string }[] {
    const rows = this.db
      .prepare(`SELECT ${KIND_SQL} AS kind, not_before, created_at FROM outbox WHERE application_id = ? AND sent_at IS NULL AND cancelled_at IS NULL AND attempts < ? ORDER BY id`)
      .all(applicationId, maxAttempts) as { kind: OutboxKind; not_before: string | null; created_at: string }[];
    return rows.map((r) => ({ kind: r.kind, sendAfter: r.not_before ?? r.created_at }));
  }

  countUnsent(maxAttempts: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts < ?").get(maxAttempts) as { n: number }).n;
  }

  countFailed(maxAttempts: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL AND attempts >= ?").get(maxAttempts) as { n: number }).n;
  }

  hasUnsent(applicationId: number, kind: OutboxKind): boolean {
    return !!this.db.prepare(`SELECT 1 FROM outbox WHERE application_id = ? AND ${KIND_SQL} = ? AND sent_at IS NULL AND cancelled_at IS NULL`).get(applicationId, kind);
  }

  // ── Conversation ─────────────────────────────────────────────────────────

  addMessage(applicationId: number, direction: "in" | "out", text: string): void {
    this.db.prepare("INSERT INTO messages (application_id, direction, text, at) VALUES (?, ?, ?, ?)").run(applicationId, direction, text, this.nowIso());
  }

  countMessages(applicationId: number, direction: "in" | "out"): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE application_id = ? AND direction = ?").get(applicationId, direction) as { n: number }).n;
  }

  /** Copy one application's incoming messages to another (same person, another group). */
  copyIncomingMessages(fromId: number, toId: number): void {
    this.db
      .prepare("INSERT INTO messages (application_id, direction, text, at) SELECT ?, 'in', text, at FROM messages WHERE application_id = ? AND direction = 'in' ORDER BY at, id")
      .run(toId, fromId);
  }

  listMessages(applicationId: number): StoredMessage[] {
    return (this.db.prepare("SELECT * FROM messages WHERE application_id = ? ORDER BY at, id").all(applicationId) as Row[]).map((r) => ({
      id: r.id as number,
      applicationId: r.application_id as number,
      direction: r.direction as "in" | "out",
      text: r.text as string,
      at: r.at as string,
    }));
  }

  addFieldEdit(e: Omit<FieldEdit, "id" | "at">): void {
    this.db
      .prepare("INSERT INTO field_edits (application_id, field_id, field_label, old_value, new_value, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(e.applicationId, e.fieldId, e.fieldLabel, e.oldValue, e.newValue, e.actor, this.nowIso());
  }

  listFieldEdits(applicationId: number): FieldEdit[] {
    return (this.db.prepare("SELECT * FROM field_edits WHERE application_id = ? ORDER BY id").all(applicationId) as Row[]).map((r) => ({
      id: r.id as number,
      applicationId: r.application_id as number,
      fieldId: r.field_id as string,
      fieldLabel: r.field_label as string,
      oldValue: (r.old_value as string | null) ?? null,
      newValue: (r.new_value as string | null) ?? null,
      actor: r.actor as "user" | "agent",
      at: r.at as string,
    }));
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

  /**
   * Sign everyone out when the dashboard passwords change. `fingerprint` comes from the
   * password hashes in .env: a new password, or removing the AI agent login, ends the
   * old sessions instead of leaving them valid for up to 7 days.
   */
  resetSessionsIfPasswordsChanged(fingerprint: string): boolean {
    if (this.getMeta("password_fingerprint") === fingerprint) return false;
    const signedOut = this.db.prepare("DELETE FROM sessions").run().changes > 0;
    this.setMeta("password_fingerprint", fingerprint);
    return signedOut;
  }

  deleteExpiredSessions(): number {
    return this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(this.nowIso()).changes;
  }

  // ── Imports waiting for confirmation ─────────────────────────────────────

  addPendingImport(kind: "blacklist" | "settings", payload: unknown): number {
    this.db.prepare("DELETE FROM pending_imports WHERE created_at < ?").run(new Date(this.now().getTime() - 86_400_000).toISOString());
    return Number(
      this.db.prepare("INSERT INTO pending_imports (kind, payload, created_at) VALUES (?, ?, ?)").run(kind, JSON.stringify(payload), this.nowIso()).lastInsertRowid,
    );
  }

  takePendingImport(id: number): { kind: "blacklist" | "settings"; payload: unknown } | undefined {
    const row = this.db.prepare("SELECT kind, payload FROM pending_imports WHERE id = ?").get(id) as { kind: "blacklist" | "settings"; payload: string } | undefined;
    if (!row) return undefined;
    this.db.prepare("DELETE FROM pending_imports WHERE id = ?").run(id);
    return { kind: row.kind, payload: JSON.parse(row.payload) };
  }

  /** Decided applications, for the decisions export. */
  listDecided(): Application[] {
    return (this.db.prepare("SELECT * FROM applications WHERE decided_at IS NOT NULL ORDER BY decided_at, id").all() as Row[]).map(toApplication);
  }

  // ── WhatsApp chat labels ─────────────────────────────────────────────────

  /**
   * The next application whose chat label is behind its state. A chat carries one
   * label, so only each chat's newest application counts (an older one for the same
   * chat is never labeled). Open applications come first, then the most recent
   * changes, so a backlog of past applicants never holds up a new one. One still
   * waiting for its approval or rejection in WhatsApp is left until WhatsApp has been
   * told, so the label never runs ahead of the random wait.
   */
  nextChatLabelJob(): ChatLabelJob | undefined {
    const row = this.db
      .prepare(
        `SELECT id, state, requester_jid, chat_label, chat_label_failures FROM applications
         WHERE (chat_label_state IS NULL OR chat_label_state != state)
           AND NOT EXISTS (SELECT 1 FROM group_ops o WHERE o.application_id = applications.id AND o.done_at IS NULL)
           AND id = (SELECT MAX(a2.id) FROM applications a2 WHERE a2.requester_jid = applications.requester_jid)
         ORDER BY CASE WHEN state IN ('WAITING_REPLY', 'NEEDS_REVIEW', 'NEEDS_HUMAN') THEN 0 ELSE 1 END, state_since DESC, id DESC
         LIMIT 1`,
      )
      .get() as { id: number; state: State; requester_jid: string; chat_label: string | null; chat_label_failures: number } | undefined;
    if (!row) return undefined;
    return { id: row.id, state: row.state, requesterJid: row.requester_jid, label: row.chat_label, failures: row.chat_label_failures };
  }

  /** Labels the bot put on this chat for its other (older) applications. */
  otherChatLabels(requesterJid: string, exceptId: number): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT chat_label FROM applications WHERE requester_jid = ? AND id != ? AND chat_label IS NOT NULL")
      .all(requesterJid, exceptId) as { chat_label: string }[];
    return rows.map((r) => r.chat_label);
  }

  /** Those labels are off the chat now: forget them. */
  clearOtherChatLabels(requesterJid: string, exceptId: number): void {
    this.db.prepare("UPDATE applications SET chat_label = NULL WHERE requester_jid = ? AND id != ? AND chat_label IS NOT NULL").run(requesterJid, exceptId);
  }

  /** The chat now carries `label` (NULL: none). `forState`: the label is up to date for this state. */
  setChatLabel(id: number, label: string | null, forState: State | null): void {
    this.db
      .prepare("UPDATE applications SET chat_label = ?, chat_label_state = ?, chat_label_failures = CASE WHEN ? IS NULL THEN chat_label_failures ELSE 0 END WHERE id = ?")
      .run(label, forState, forState, id);
  }

  /** A try failed. After `giveUpAfter` failures the label is left as it is for this state. Returns the failure count. */
  chatLabelFailed(id: number, giveUpAfter: number): number {
    this.db.prepare("UPDATE applications SET chat_label_failures = chat_label_failures + 1 WHERE id = ?").run(id);
    const failures = (this.db.prepare("SELECT chat_label_failures AS n FROM applications WHERE id = ?").get(id) as { n: number } | undefined)?.n ?? 0;
    if (failures >= giveUpAfter) this.db.prepare("UPDATE applications SET chat_label_state = state, chat_label_failures = 0 WHERE id = ?").run(id);
    return failures;
  }

  /** The chat label the bot last set on an application's chat (for tests and the history). */
  chatLabelOf(id: number): string | null {
    return (this.db.prepare("SELECT chat_label FROM applications WHERE id = ?").get(id) as { chat_label: string | null } | undefined)?.chat_label ?? null;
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
