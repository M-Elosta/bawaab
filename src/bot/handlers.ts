// What the bot does when something happens in WhatsApp.
// All WhatsApp access goes through the WhatsApp interface, so this is tested with the fake.
import type { Config } from "../config.ts";
import type { BotSettings } from "../settings.ts";
import { primaryValues, readConversation, readForm, renderForm, storableMessage, type Answer } from "../core/form.ts";
import { gaussianAround, gaussianBetween, pick } from "../core/timing.ts";
import { quietHoursEnd } from "../core/sending.ts";
import { isOpen, TRANSITIONS, type Actor, type State } from "../core/states.ts";
import { localYear } from "../core/time.ts";
import { TransitionError, type AnswerSource, type Application, type ApplicationUpdate, type NewGroupOp, type Repo } from "../db/queries.ts";
import { classifyGroupOpError, GROUP_OP_GAP_SEC, GROUP_OP_LIMIT, groupOpWaitUntil, type GroupOpErrorCode } from "../antiban/group-ops.ts";
import type { Logger } from "../logger.ts";
import { DEFAULT_TEXTS, renderText, formatDeadline, pickIntro, type GroupTexts } from "../core/texts.ts";
import {
  normalizeJid,
  phoneFromPnJid,
  phoneToJid,
  type IncomingText,
  type JoinRequestEvent,
  type ParticipantsAddedEvent,
  type Person,
  type WhatsApp,
} from "./whatsapp.ts";

export interface BotDeps {
  repo: Repo;
  wa: WhatsApp;
  config: Pick<Config, "TZ"> & Partial<Pick<Config, "ADMIN_PHONE" | "DASHBOARD_URL">>;
  /** Group, timing and form settings. Read on every use: they can change. */
  settings: BotSettings;
  /** Random numbers for the delays (tests pass a fixed one). */
  random?: () => number;
  logger: Logger;
  /** Waits before checking group membership after an admin handled a request in WhatsApp. */
  sleep?: (ms: number) => Promise<void>;
  protection?: BotProtection | undefined;
  /** Run `fn` after `ms` (read receipts). Tests pass their own. */
  schedule?: (ms: number, fn: () => void) => void;
}

/** Messages a decision can send, per the group's settings. */
export type DecisionMessageKind = "approved" | "rejected" | "expired";

export type DecisionResult =
  /** `queued`: waiting in the WhatsApp queue until about this time (ISO); the application is unchanged until then. */
  | { ok: true; app: Application; queued?: string }
  | { ok: false; cancelled: boolean; error: string };

/** Read receipts: a bell curve centred on 30 seconds, between 5 and 120. */
export const READ_DELAY_SEC = { centre: 30, sd: 15, min: 5, max: 120 } as const;

/** A reject while WhatsApp isn't connected is tried again after this long (and every 15 s after). */
const RETRY_OFFLINE_MS = 60_000;

/** Meta keys for the group-operation limits. */
export const GROUP_OP_TIMES_KEY = "group_op_times";
export const NEXT_GROUP_OP_KEY = "next_group_op_at";

/** What the bot asks the anti-ban protections (src/protection.ts). */
export interface BotProtection {
  pausedReason(): string | undefined;
  /** Nothing goes out until then (15 minutes after a connect, restart or "Start sending"). */
  allBlockedUntil?(): Date | undefined;
  onGroupOpError(code: GroupOpErrorCode): void;
}

export interface ReconcileResult {
  created: number;
  cancelled: number;
  approved: number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Does this application belong to this person? Matches LID, phone JID or phone number. */
function matches(app: Application, person: Person): boolean {
  const jids = [person.jid, person.altJid].filter((j): j is string => !!j).map(normalizeJid);
  if (jids.includes(normalizeJid(app.requesterJid))) return true;
  const phone = phoneFromPnJid(person.altJid) ?? phoneFromPnJid(person.jid);
  return !!phone && app.phone === phone;
}

function sameGroup(a: string, b: string): boolean {
  return normalizeJid(a) === normalizeJid(b);
}

export class Bot {
  private readonly deps: BotDeps;
  private readonly sleep: (ms: number) => Promise<void>;
  /**
   * Applications the bot is approving/rejecting right now. WhatsApp echoes our own
   * actions back as events; while an action is in flight we ignore those echoes.
   */
  private readonly inFlight = new Set<number>();

  private readonly random: () => number;

  constructor(deps: BotDeps) {
    this.deps = deps;
    this.sleep = deps.sleep ?? realSleep;
    this.random = deps.random ?? Math.random;
  }

  /** Is this group screened? Only enabled groups are; everything else is ignored. */
  private isEnabled(groupJid: string): boolean {
    return this.deps.settings.groups.isEnabled(groupJid);
  }

  /** A group's message, with {GROUP_NAME}, {FORM} and {DEADLINE} filled in. */
  groupText(groupJid: string, pickText: (t: GroupTexts) => string): string {
    const { settings } = this.deps;
    const group = settings.groups.get(groupJid);
    const texts = group?.texts ?? DEFAULT_TEXTS;
    return renderText(pickText(texts), {
      groupName: group?.name ?? "our group",
      form: renderForm(settings.groups.formFor(groupJid)),
      deadline: formatDeadline(settings.timing().replyDeadlineHours),
    });
  }

  /** The approved / rejected / expired message for this application, if its group sends one. */
  decisionMessage(app: Application, kind: DecisionMessageKind): string | undefined {
    const texts = this.deps.settings.groups.get(app.groupJid)?.texts;
    if (!texts || !texts[kind].on) return undefined;
    return this.groupText(app.groupJid, (t) => t[kind].text);
  }

  private introSendTime(): string {
    const delaySec = pick(this.deps.settings.timing().introDelaySec, this.random);
    return new Date(this.deps.repo.now().getTime() + delaySec * 1000).toISOString();
  }

  // ── Join requests ────────────────────────────────────────────────────────

  async handleJoinRequest(event: JoinRequestEvent, source = "event"): Promise<void> {
    const { repo, logger } = this.deps;
    // Only enabled groups are screened. Everything about other groups is ignored.
    if (!this.isEnabled(event.groupJid)) return;

    const phone = phoneFromPnJid(event.phoneJid) ?? (await this.deps.wa.phoneForJid(event.requesterJid));
    const personApps = repo.findOpenApplications([event.requesterJid, event.phoneJid], phone);
    const here = personApps.find((a) => sameGroup(a.groupJid, event.groupJid));

    if (event.action === "created") {
      if (here) {
        if (!here.phone && phone) repo.updateApplication(here.id, { phone });
        logger.info({ applicationId: here.id }, "join request for someone who already has an open application in this group, ignoring");
        return;
      }
      const blacklisted = repo.findBlacklisted({ phone, groupJid: event.groupJid });
      if (blacklisted) {
        repo.recordBlacklistHit(blacklisted.id);
        const app = repo.createApplication({
          groupJid: event.groupJid,
          requesterJid: event.requesterJid,
          phone,
          state: "REJECTED",
          actor: "bot",
          detail: `Blacklisted phone number. Rejected without a message. Source: ${source}.`,
        });
        // Already decided (REJECTED); only WhatsApp is left. Follows the group-operation limits.
        await this.groupOp({
          applicationId: app.id,
          groupJid: app.groupJid,
          requesterJid: app.requesterJid,
          action: "reject",
          targetState: null,
          actor: "bot",
          eventAction: "blacklisted",
          detail: null,
          note: null,
          message: null,
          notBefore: null,
        });
        logger.info({ applicationId: app.id }, "blacklisted requester rejected");
        return;
      }
      const app = repo.createApplication({
        groupJid: event.groupJid,
        requesterJid: event.requesterJid,
        phone,
        state: "WAITING_REPLY",
        actor: "bot",
        detail: `New join request. Source: ${source}.`,
      });
      const sibling = personApps[0];
      if (!sibling) {
        repo.enqueue({
          kind: "intro",
          toJid: app.requesterJid,
          // One of the group's intro versions, picked at random for each applicant.
          body: this.groupText(app.groupJid, (t) => pickIntro(t, this.random)),
          applicationId: app.id,
          notBefore: this.introSendTime(),
        });
        repo.addEvent(app.id, "bot", "intro_queued", "Intro message queued");
      } else {
        // Same person, another group: it's one private chat, so no second form.
        // A warm message: the outbox gives it the short warm delay.
        repo.enqueue({
          kind: "also_received",
          toJid: app.requesterJid,
          body: this.groupText(app.groupJid, (t) => t.alsoReceived),
          applicationId: app.id,
        });
        repo.copyIncomingMessages(sibling.id, app.id);
        repo.addEvent(app.id, "bot", "also_received_queued", `Also has Applicant #${sibling.id} open; their reply counts for both`);
        if (sibling.state !== "WAITING_REPLY") {
          this.settleFromConversation(app, `Already replied for Applicant #${sibling.id}`, sibling.repliedAt);
        } else if (sibling.quietUntil) {
          repo.updateApplication(app.id, { quietUntil: sibling.quietUntil, repliedAt: sibling.repliedAt });
        }
      }
      logger.info({ applicationId: app.id, requester: app.requesterJid, hasPhone: !!phone, alsoHas: sibling?.id ?? null }, "new application");
      return;
    }

    const existing = here;
    if (!existing || this.inFlight.has(existing.id)) return;

    if (event.action === "revoked") {
      this.safeTransition(existing.id, "CANCELLED", "whatsapp", "withdrawn", "The applicant withdrew the request in WhatsApp");
      return;
    }

    if (event.action === "rejected") {
      // WhatsApp reports "request removed by someone else" for an admin's rejection,
      // and possibly also when an admin approves. Check membership to tell them apart.
      await this.sleep(5_000);
      await this.settleHandledInWhatsApp(existing.id);
      return;
    }

    logger.info({ action: event.action }, "unknown join request action, ignoring");
  }

  /** An admin handled the request in WhatsApp: APPROVED if the person is now a member, else CANCELLED. */
  private async settleHandledInWhatsApp(applicationId: number, members?: Person[]): Promise<"approved" | "cancelled" | "unchanged"> {
    const app = this.deps.repo.getApplication(applicationId);
    if (!app || !isOpen(app.state) || this.inFlight.has(app.id)) return "unchanged";
    let list = members;
    if (!list) {
      try {
        list = await this.deps.wa.listGroupMembers(app.groupJid);
      } catch (err) {
        this.deps.logger.warn({ err }, "could not list group members");
        return "unchanged";
      }
    }
    if (list.some((m) => matches(app, m))) {
      return this.safeTransition(app.id, "APPROVED", "whatsapp", "approved_in_whatsapp", "An admin approved the request inside WhatsApp")
        ? "approved"
        : "unchanged";
    }
    return this.safeTransition(app.id, "CANCELLED", "whatsapp", "handled_in_whatsapp", "The request was handled inside WhatsApp (rejected by an admin, or gone)")
      ? "cancelled"
      : "unchanged";
  }

  // ── Private messages ─────────────────────────────────────────────────────

  /**
   * A private text message. If the sender has an open application, the text is
   * saved to its conversation (and nothing else is ever saved).
   * - WAITING_REPLY: the quiet period restarts. When it ends (see processQuiet),
   *   the fields are read from the conversation and the applicant moves to review.
   * - NEEDS_REVIEW / NEEDS_HUMAN: saved; empty fields are filled if the message has them.
   */
  async handleText(msg: IncomingText): Promise<void> {
    const { repo, wa, config, settings } = this.deps;
    const own = wa.ownJids().map(normalizeJid);
    if (own.includes(normalizeJid(msg.fromJid))) return;

    const phone = phoneFromPnJid(msg.altJid) ?? phoneFromPnJid(msg.fromJid);
    // One private chat, so a message counts for all of this person's open applications.
    const apps = repo.findOpenApplications([msg.fromJid, msg.altJid], phone);
    if (apps.length === 0) return;
    this.scheduleRead(msg);
    const stored = storableMessage(msg.text);
    const quietUntil = new Date(repo.now().getTime() + pick(settings.timing().quietMin, this.random) * 60_000).toISOString();

    for (const app of apps) {
      if (!app.phone && phone) repo.updateApplication(app.id, { phone });
      repo.addMessage(app.id, "in", stored);
      repo.addEvent(app.id, "bot", "reply_received", null);

      if (app.state === "WAITING_REPLY") {
        repo.updateApplication(app.id, { quietUntil, ...(app.repliedAt ? {} : { repliedAt: repo.now().toISOString() }) });
        continue;
      }

      // Already in review: fill only fields that are still empty.
      const reading = readForm(stored, settings.groups.formFor(app.groupJid), localYear(repo.now(), config.TZ));
      const filled = Object.keys(reading.answers).filter((id) => app.answers[id] === undefined);
      if (filled.length === 0) continue;
      const answers = { ...app.answers };
      const sources = { ...app.answerSources };
      for (const id of filled) {
        answers[id] = reading.answers[id] as Answer;
        sources[id] = { from: "message", at: repo.now().toISOString() };
      }
      const fields = this.answerFields(app.groupJid, answers, sources);
      if (await this.rejectIfBlacklisted(app, phone, fields.andrewId ?? null, fields)) continue;
      repo.updateApplication(app.id, fields);
      repo.addEvent(app.id, "bot", "fields_filled", `${filled.length} empty field(s) filled from a later message`);
    }
  }

  /**
   * Applicants whose quiet period ended: read their fields from the whole
   * conversation, move them to Needs review, and send "received".
   * Called every few seconds by a timer.
   */
  async processQuiet(): Promise<number> {
    const { repo } = this.deps;
    let moved = 0;
    const receivedSent = new Map<string, number>(); // requester -> application that got "received"
    for (const app of repo.listQuietDone()) {
      if (this.inFlight.has(app.id)) continue;
      const settled = await this.settleFromConversation(app, "Reply received", app.repliedAt);
      if (!settled) continue;
      // One "received" per person, even if several of their applications settle together.
      const already = receivedSent.get(app.requesterJid);
      if (already === undefined) {
        repo.enqueue({ kind: "received", toJid: app.requesterJid, body: this.groupText(app.groupJid, (t) => t.received), applicationId: app.id });
        receivedSent.set(app.requesterJid, app.id);
      } else {
        repo.addEvent(app.id, "bot", "received_shared", `"Received" was sent once, with Applicant #${already}`);
      }
      moved++;
    }
    return moved;
  }

  /**
   * Read the fields from the application's conversation with its group's form and
   * move it to Needs review (or reject it if blacklisted). False if it was rejected.
   */
  private settleFromConversation(app: Application, why: string, repliedAt: string | null): boolean | Promise<boolean> {
    const { repo, config, settings } = this.deps;
    const texts = repo.listMessages(app.id).filter((m) => m.direction === "in").map((m) => m.text);
    const form = settings.groups.formFor(app.groupJid);
    const read = readConversation(texts, form, localYear(repo.now(), config.TZ));
    const answers = { ...app.answers, ...read };
    const sources: Record<string, AnswerSource> = { ...app.answerSources };
    for (const id of Object.keys(read)) sources[id] = { from: "message", at: repo.now().toISOString() };
    const fields = this.answerFields(app.groupJid, answers, sources);
    const update = { ...fields, quietUntil: null, repliedAt: repliedAt ?? repo.now().toISOString() };
    const blacklisted = repo.findBlacklisted({ phone: app.phone, andrewId: fields.andrewId ?? null, groupJid: app.groupJid });
    if (blacklisted) return this.rejectIfBlacklisted(app, app.phone ?? undefined, fields.andrewId ?? null, update).then(() => false);
    const found = Object.keys(read).length;
    repo.transition(app.id, "NEEDS_REVIEW", {
      actor: "bot",
      action: "replied",
      detail: `${why}: ${found} of ${form.length} field(s) read from the messages`,
      fields: update,
    });
    this.deps.logger.info({ applicationId: app.id, fieldsRead: found }, "moved to review");
    this.notifyAdmin(app.id);
    return true;
  }

  /** Optional instant WhatsApp to the admin. Only the applicant's number, never their text. */
  private notifyAdmin(applicationId: number): void {
    const { settings, config, repo } = this.deps;
    if (!settings.notifyAdminOnReview?.() || !config.ADMIN_PHONE) return;
    const link = config.DASHBOARD_URL ? ` ${config.DASHBOARD_URL.replace(/\/$/, "")}/applications/${applicationId}` : "";
    repo.enqueue({ kind: "alert", toJid: phoneToJid(config.ADMIN_PHONE), body: `Bawwab: Applicant #${applicationId} is waiting for review.${link}`, applicationId: null });
  }

  /** Answers plus the name / Andrew ID / year columns derived from them. */
  private answerFields(groupJid: string, answers: Record<string, Answer>, sources: Record<string, AnswerSource>): ApplicationUpdate {
    const p = primaryValues(answers, this.deps.settings.groups.formFor(groupJid));
    return { answers, answerSources: sources, name: p.name, andrewId: p.andrewId, gradYear: p.gradYear };
  }

  /** Blacklisted phone or Andrew ID: save what we read, reject in WhatsApp, no message. */
  private async rejectIfBlacklisted(
    app: Application,
    phone: string | undefined,
    andrewId: string | null | undefined,
    fields: ApplicationUpdate,
  ): Promise<boolean> {
    const blacklisted = this.deps.repo.findBlacklisted({ phone: phone ?? app.phone, andrewId, groupJid: app.groupJid });
    if (!blacklisted) return false;
    this.deps.repo.updateApplication(app.id, fields);
    const result = await this.decide(app.id, "reject", "REJECTED", {
      actor: "bot",
      action: "blacklisted",
      detail: `Matches a blacklisted ${blacklisted.kind === "phone" ? "phone number" : "Andrew ID"}. Rejected without a message.`,
    });
    if (result.ok) this.deps.repo.recordBlacklistHit(blacklisted.id);
    else this.deps.logger.warn({ applicationId: app.id, error: result.error }, "could not reject blacklisted applicant");
    return true;
  }

  /**
   * Mark an applicant's message as read like a person would: after a bell-curve
   * delay centred on 30 seconds (5 to 120), never instantly, and not during the
   * quiet hours (then a little after they end).
   */
  private scheduleRead(msg: IncomingText): void {
    if (msg.ref === undefined) return;
    const { repo, wa, config, settings, logger } = this.deps;
    const delayMs = Math.round(gaussianAround(READ_DELAY_SEC.centre, READ_DELAY_SEC.sd, READ_DELAY_SEC.min, READ_DELAY_SEC.max, this.random) * 1000);
    const now = repo.now();
    const quietEnd = quietHoursEnd(new Date(now.getTime() + delayMs), config.TZ, settings.timing().quietHours);
    const at = quietEnd ? quietEnd.getTime() + delayMs : now.getTime() + delayMs;
    const schedule = this.deps.schedule ?? ((ms: number, fn: () => void) => void setTimeout(fn, ms).unref());
    schedule(at - now.getTime(), () => {
      wa.markRead(msg.ref).catch((err: unknown) => logger.debug({ err: err instanceof Error ? err.message : String(err) }, "could not mark as read"));
    });
  }

  // ── People added to the group ────────────────────────────────────────────

  async handleParticipantsAdded(event: ParticipantsAddedEvent): Promise<void> {
    for (const p of event.participants) {
      const phone = phoneFromPnJid(p.altJid) ?? phoneFromPnJid(p.jid);
      const app = this.deps.repo.findOpenApplications([p.jid, p.altJid], phone).find((a) => sameGroup(a.groupJid, event.groupJid));
      if (!app || !sameGroup(app.groupJid, event.groupJid) || !this.isEnabled(app.groupJid) || this.inFlight.has(app.id)) continue;
      this.safeTransition(app.id, "APPROVED", "whatsapp", "approved_in_whatsapp", "Joined the group (approved by an admin inside WhatsApp)");
    }
  }

  // ── Reconcile with WhatsApp's list of pending requests ───────────────────

  /**
   * Create applications for requests we missed while offline, and close open
   * applications whose request is no longer pending (approved or handled in WhatsApp).
   */
  async reconcile(): Promise<ReconcileResult> {
    const total: ReconcileResult = { created: 0, cancelled: 0, approved: 0 };
    for (const group of this.deps.settings.groups.enabled()) {
      const r = await this.reconcileGroup(group.jid);
      total.created += r.created;
      total.cancelled += r.cancelled;
      total.approved += r.approved;
    }
    return total;
  }

  /** One enabled group: pick up missed requests, close applications whose request is gone. */
  async reconcileGroup(group: string): Promise<ReconcileResult> {
    const { repo, wa, logger } = this.deps;
    const result: ReconcileResult = { created: 0, cancelled: 0, approved: 0 };
    if (!wa.isConnected()) {
      logger.warn("reconcile skipped: WhatsApp is not connected");
      return result;
    }
    let pending: Person[];
    let members: Person[];
    try {
      pending = await wa.listJoinRequests(group);
      members = await wa.listGroupMembers(group);
    } catch (err) {
      logger.error({ err, group }, "reconcile skipped: could not read the group from WhatsApp");
      return result;
    }

    for (const p of pending) {
      const phone = phoneFromPnJid(p.altJid) ?? phoneFromPnJid(p.jid);
      const has = () => repo.findOpenApplications([p.jid, p.altJid], phone).some((a) => sameGroup(a.groupJid, group));
      if (has()) continue;
      await this.handleJoinRequest({ groupJid: group, requesterJid: p.jid, phoneJid: p.altJid, action: "created" }, "reconcile");
      if (has()) result.created++;
    }

    for (const app of repo.listOpenApplications()) {
      if (!sameGroup(app.groupJid, group) || pending.some((p) => matches(app, p))) continue;
      const outcome = await this.settleHandledInWhatsApp(app.id, members);
      if (outcome === "approved") result.approved++;
      if (outcome === "cancelled") result.cancelled++;
    }
    logger.info({ group, ...result }, "reconcile done");
    return result;
  }

  // ── Approve / reject in WhatsApp, then record it ─────────────────────────

  /**
   * At every start, before connecting: cancel queued intros and reminders (they
   * would go to people who haven't written yet). They stay in the outbox, marked
   * cancelled, and the history says so.
   */
  cancelQueuedColdOnStart(): number {
    const { repo, logger } = this.deps;
    const cancelled = repo.cancelUnsent(["intro", "reminder", "reask"]);
    for (const c of cancelled) {
      if (c.applicationId !== null) repo.addEvent(c.applicationId, "bot", "message_cancelled", c.kind);
    }
    if (cancelled.length) logger.info({ count: cancelled.length }, "cancelled queued intros and reminders at start");
    return cancelled.length;
  }

  // ── Approving and rejecting in WhatsApp ("group operations") ─────────────
  //
  // WhatsApp limits these: at most 3 per 10 minutes, a random 30 to 120 seconds
  // apart. One that has to wait goes into the group_ops queue and runs later
  // (processGroupOps, every 15 seconds); the application keeps its state until then.

  /** When the next group operation may run, or undefined if now. Paused sending holds them too. */
  groupOpWaitUntil(): Date | undefined {
    const { repo } = this.deps;
    const now = repo.now().getTime();
    let times: number[] = [];
    try {
      times = JSON.parse(repo.getMeta(GROUP_OP_TIMES_KEY) ?? "[]") as number[];
    } catch {
      times = [];
    }
    const next = repo.getMeta(NEXT_GROUP_OP_KEY);
    const until = groupOpWaitUntil(now, times, next ? new Date(next).getTime() : undefined);
    return until === undefined ? undefined : new Date(until);
  }

  /** Remember that an operation reached WhatsApp: it counts in the 10-minute window, and the next one waits 30 to 120 s. */
  private noteGroupOpRan(): void {
    const { repo } = this.deps;
    const now = repo.now().getTime();
    let times: number[] = [];
    try {
      times = JSON.parse(repo.getMeta(GROUP_OP_TIMES_KEY) ?? "[]") as number[];
    } catch {
      times = [];
    }
    times = [...times.filter((t) => now - t < GROUP_OP_LIMIT.windowMs), now];
    repo.setMeta(GROUP_OP_TIMES_KEY, JSON.stringify(times));
    const gapMs = Math.round(gaussianBetween(GROUP_OP_GAP_SEC.min, GROUP_OP_GAP_SEC.max, this.random) * 1000);
    repo.setMeta(NEXT_GROUP_OP_KEY, new Date(now + gapMs).toISOString());
  }

  /**
   * Approve or reject the WhatsApp request, then move the application to `target`.
   * If WhatsApp says the request no longer exists, the application becomes CANCELLED.
   * If the group-operation limits apply, it waits in the queue: the result says `queued`.
   */
  async decide(
    applicationId: number,
    decision: "approve" | "reject",
    target: State,
    opts: { actor: Actor; action: string; detail?: string | null; note?: string | null; message?: string | null },
  ): Promise<DecisionResult> {
    const { repo, wa } = this.deps;
    const app = repo.getApplication(applicationId);
    if (!app) return { ok: false, cancelled: false, error: "This application does not exist." };
    if (!TRANSITIONS[app.state].includes(target)) {
      return { ok: false, cancelled: false, error: `This application is already ${app.state}.` };
    }
    if (this.inFlight.has(app.id)) return { ok: false, cancelled: false, error: "Another action on this application is still running." };
    if (repo.pendingGroupOpFor(app.id)) {
      return { ok: false, cancelled: false, error: "This application is already waiting in the WhatsApp queue. Nothing was changed." };
    }
    const op: NewGroupOp = {
      applicationId: app.id,
      groupJid: app.groupJid,
      requesterJid: app.requesterJid,
      action: decision,
      targetState: target,
      actor: opts.actor,
      eventAction: opts.action,
      detail: opts.detail ?? null,
      note: opts.note ?? null,
      message: opts.message ?? null,
      notBefore: null,
    };
    if (!wa.isConnected()) {
      if (decision === "approve") {
        return { ok: false, cancelled: false, error: "WhatsApp is not connected right now, so nothing was changed. Try again in a minute." };
      }
      // A reject waits and is retried once WhatsApp is back.
      return this.queueGroupOp(op, new Date(repo.now().getTime() + RETRY_OFFLINE_MS));
    }
    return this.groupOp(op);
  }

  /** Run the operation now if the limits allow, else queue it. */
  private async groupOp(op: NewGroupOp): Promise<DecisionResult> {
    const now = this.deps.repo.now().getTime();
    const hold = this.deps.protection?.allBlockedUntil?.();
    const wait =
      this.groupOpWaitUntil() ??
      (this.deps.protection?.pausedReason() ? new Date(now + 60_000) : undefined) ??
      (hold && hold.getTime() > now ? hold : undefined);
    if (wait) return this.queueGroupOp(op, wait);
    return this.runGroupOp(op);
  }

  private queueGroupOp(op: NewGroupOp, at: Date, existingId?: number, error?: string): DecisionResult {
    const { repo } = this.deps;
    if (existingId !== undefined) repo.delayGroupOp(existingId, at.toISOString(), error ?? "waiting");
    else {
      repo.addGroupOp({ ...op, notBefore: at.toISOString() });
      repo.addEvent(op.applicationId, op.actor, "group_op_queued", op.action);
    }
    return { ok: true, app: repo.getApplication(op.applicationId)!, queued: at.toISOString() };
  }

  /** Call WhatsApp for one operation and record the outcome. */
  private async runGroupOp(op: NewGroupOp, existingId?: number): Promise<DecisionResult> {
    const { repo, wa } = this.deps;
    const app = repo.getApplication(op.applicationId)!;
    this.inFlight.add(app.id);
    try {
      let result;
      try {
        result = await wa.updateJoinRequest(op.groupJid, op.requesterJid, op.action);
      } catch (err) {
        result = { ok: false as const, gone: false, error: err instanceof Error ? err.message : String(err) };
      }
      this.noteGroupOpRan();
      const finish = (outcome: "done" | "failed" | "gone", error?: string) => {
        if (existingId !== undefined) repo.finishGroupOp(existingId, outcome, error);
      };
      if (result.ok) {
        finish("done");
        // Every reject says in the history that WhatsApp confirmed it.
        if (op.action === "reject") repo.addEvent(app.id, "whatsapp", "whatsapp_rejected", null);
        if (!op.targetState) return { ok: true, app };
        const fields = op.note ? { note: op.note } : undefined;
        const updated = repo.transition(app.id, op.targetState, { actor: op.actor, action: op.eventAction, detail: op.detail, ...(fields ? { fields } : {}) });
        // A message to the applicant about the decision, if the caller passed one.
        const target = op.targetState;
        const kind = target === "APPROVED" ? "approved" : target === "EXPIRED" ? "expired" : target === "REJECTED" ? "rejected" : undefined;
        if (op.message && kind) {
          repo.enqueue({ kind, toJid: app.requesterJid, body: op.message, applicationId: app.id });
          repo.addEvent(app.id, op.actor, "message_queued", `The ${kind} message was queued`);
        }
        return { ok: true, app: updated };
      }
      if (result.gone) {
        finish("gone", result.error);
        if (op.action === "reject") repo.addEvent(app.id, "bot", "whatsapp_reject_failed", `the request no longer exists in WhatsApp (${result.error})`);
        if (op.targetState && isOpen(app.state)) {
          repo.transition(app.id, "CANCELLED", {
            actor: "bot",
            action: "request_gone",
            detail: `Tried to ${op.action}, but WhatsApp says the request no longer exists (${result.error}).`,
          });
        }
        return { ok: false, cancelled: true, error: "WhatsApp says this request no longer exists (withdrawn, or handled inside WhatsApp). It is now marked Cancelled." };
      }
      // WhatsApp limiting us is a warning sign: wait out the window (10 minutes), don't retry quickly.
      const limited = classifyGroupOpError(result.error);
      if (limited) {
        this.deps.protection?.onGroupOpError(limited);
        repo.addEvent(app.id, "bot", "group_op_limited", `WhatsApp said ${limited}`);
        return this.queueGroupOp(op, new Date(repo.now().getTime() + GROUP_OP_LIMIT.windowMs), existingId, result.error);
      }
      // The connection dropped during the call: wait for WhatsApp and try again.
      if (!wa.isConnected()) {
        repo.addEvent(app.id, "bot", "group_op_retry", result.error);
        return this.queueGroupOp(op, new Date(repo.now().getTime() + RETRY_OFFLINE_MS), existingId, result.error);
      }
      finish("failed", result.error);
      if (op.action === "reject") repo.addEvent(app.id, "bot", "whatsapp_reject_failed", result.error);
      else repo.addEvent(app.id, "bot", "whatsapp_error", `Could not ${op.action} in WhatsApp: ${result.error}`);
      return { ok: false, cancelled: false, error: `WhatsApp refused to ${op.action}: ${result.error}. Nothing was changed.` };
    } catch (err) {
      if (err instanceof TransitionError) return { ok: false, cancelled: false, error: err.message };
      throw err;
    } finally {
      this.inFlight.delete(app.id);
    }
  }

  /**
   * Run the oldest queued operation if its time has come and the limits allow.
   * Called every 15 seconds. Returns what happened, for tests.
   */
  async processGroupOps(): Promise<"idle" | "waiting" | "offline" | "paused" | "ran" | "dropped"> {
    const { repo, wa } = this.deps;
    const op = repo.nextGroupOp();
    if (!op) return repo.pendingGroupOps().length ? "waiting" : "idle";
    if (this.deps.protection?.pausedReason()) return "paused";
    const hold = this.deps.protection?.allBlockedUntil?.();
    if (hold && hold.getTime() > repo.now().getTime()) return "waiting";
    if (this.groupOpWaitUntil()) return "waiting";
    if (!wa.isConnected()) return "offline";
    const app = repo.getApplication(op.applicationId);
    if (!app || (op.targetState && !TRANSITIONS[app.state].includes(op.targetState))) {
      repo.finishGroupOp(op.id, "dropped");
      if (app) repo.addEvent(app.id, "bot", "group_op_dropped", `${op.action}: the application is already ${app.state}`);
      return "dropped";
    }
    if (this.inFlight.has(app.id)) return "waiting";
    await this.runGroupOp(op, op.id);
    return "ran";
  }

  private safeTransition(id: number, to: State, actor: Actor, action: string, detail: string): boolean {
    try {
      this.deps.repo.transition(id, to, { actor, action, detail });
      this.deps.logger.info({ applicationId: id, to, action }, "application updated");
      return true;
    } catch (err) {
      if (err instanceof TransitionError) {
        this.deps.logger.warn({ applicationId: id, to, err: err.message }, "state change not allowed, ignoring");
        return false;
      }
      throw err;
    }
  }
}
