// What the bot does when something happens in WhatsApp.
// All WhatsApp access goes through the WhatsApp interface, so this is tested with the fake.
import type { Config } from "../config.ts";
import type { BotSettings } from "../settings.ts";
import { primaryValues, readConversation, readForm, renderForm, storableMessage, type Answer } from "../core/form.ts";
import { pick } from "../core/timing.ts";
import { isOpen, TRANSITIONS, type Actor, type State } from "../core/states.ts";
import { localYear } from "../core/time.ts";
import { TransitionError, type AnswerSource, type Application, type ApplicationUpdate, type Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import { DEFAULT_TEXTS, renderText, formatDeadline, type GroupTexts } from "../core/texts.ts";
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
}

/** Messages a decision can send, per the group's settings. */
export type DecisionMessageKind = "approved" | "rejected" | "expired";

export type DecisionResult =
  | { ok: true; app: Application }
  | { ok: false; cancelled: boolean; error: string };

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
        const app = repo.createApplication({
          groupJid: event.groupJid,
          requesterJid: event.requesterJid,
          phone,
          state: "REJECTED",
          actor: "bot",
          detail: `Blacklisted phone number. Rejected without a message. Source: ${source}.`,
        });
        const result = await this.deps.wa.updateJoinRequest(app.groupJid, app.requesterJid, "reject").catch((err: unknown) => ({
          ok: false as const,
          gone: false,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (!result.ok) repo.addEvent(app.id, "bot", "whatsapp_error", `Could not reject in WhatsApp: ${result.error}`);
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
          body: this.groupText(app.groupJid, (t) => t.intro),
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
    if (!result.ok) this.deps.logger.warn({ applicationId: app.id, error: result.error }, "could not reject blacklisted applicant");
    return true;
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
   * Approve or reject the WhatsApp request, then move the application to `target`.
   * If WhatsApp says the request no longer exists, the application becomes CANCELLED.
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
    if (!wa.isConnected()) return { ok: false, cancelled: false, error: "WhatsApp is not connected right now, so nothing was changed. Try again in a minute." };

    this.inFlight.add(app.id);
    try {
      let result;
      try {
        result = await wa.updateJoinRequest(app.groupJid, app.requesterJid, decision);
      } catch (err) {
        result = { ok: false as const, gone: false, error: err instanceof Error ? err.message : String(err) };
      }
      const fields = opts.note ? { note: opts.note } : undefined;
      if (result.ok) {
        const updated = repo.transition(app.id, target, { actor: opts.actor, action: opts.action, detail: opts.detail ?? null, ...(fields ? { fields } : {}) });
        // A message to the applicant about the decision, if the caller passed one.
        const kind = target === "APPROVED" ? "approved" : target === "EXPIRED" ? "expired" : target === "REJECTED" ? "rejected" : undefined;
        if (opts.message && kind) {
          repo.enqueue({ kind, toJid: app.requesterJid, body: opts.message, applicationId: app.id });
          repo.addEvent(app.id, opts.actor, "message_queued", `The ${kind} message was queued`);
        }
        return { ok: true, app: updated };
      }
      if (result.gone) {
        repo.transition(app.id, "CANCELLED", {
          actor: "bot",
          action: "request_gone",
          detail: `Tried to ${decision}, but WhatsApp says the request no longer exists (${result.error}).`,
        });
        return { ok: false, cancelled: true, error: "WhatsApp says this request no longer exists (withdrawn, or handled inside WhatsApp). It is now marked Cancelled." };
      }
      repo.addEvent(app.id, "bot", "whatsapp_error", `Could not ${decision} in WhatsApp: ${result.error}`);
      return { ok: false, cancelled: false, error: `WhatsApp refused to ${decision}: ${result.error}. Nothing was changed.` };
    } catch (err) {
      if (err instanceof TransitionError) return { ok: false, cancelled: false, error: err.message };
      throw err;
    } finally {
      this.inFlight.delete(app.id);
    }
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
