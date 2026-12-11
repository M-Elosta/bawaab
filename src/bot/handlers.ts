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
import { introMessage, RECEIVED_MESSAGE } from "./messages.ts";
import {
  normalizeJid,
  phoneFromPnJid,
  type IncomingText,
  type JoinRequestEvent,
  type ParticipantsAddedEvent,
  type Person,
  type WhatsApp,
} from "./whatsapp.ts";

export interface BotDeps {
  repo: Repo;
  wa: WhatsApp;
  config: Pick<Config, "TZ">;
  /** Group, timing and form settings. Read on every use: they can change. */
  settings: BotSettings;
  /** Random numbers for the delays (tests pass a fixed one). */
  random?: () => number;
  logger: Logger;
  /** Waits before checking group membership after an admin handled a request in WhatsApp. */
  sleep?: (ms: number) => Promise<void>;
}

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

  /** Is this the group we guard right now? */
  private isOurGroup(groupJid: string): boolean {
    const current = this.deps.settings.groupJid();
    return !!current && sameGroup(groupJid, current);
  }

  // ── Join requests ────────────────────────────────────────────────────────

  async handleJoinRequest(event: JoinRequestEvent, source = "event"): Promise<void> {
    const { repo, logger } = this.deps;
    // New requests only count for the guarded group. Updates (withdrawn, handled by
    // an admin) apply to whichever group the open application belongs to.
    if (event.action === "created" && !this.isOurGroup(event.groupJid)) return;

    const phone = phoneFromPnJid(event.phoneJid) ?? (await this.deps.wa.phoneForJid(event.requesterJid));
    const found = repo.findOpenApplication([event.requesterJid, event.phoneJid], phone);

    if (event.action === "created") {
      const existing = found;
      if (existing) {
        if (!existing.phone && phone) repo.updateApplication(existing.id, { phone });
        logger.info({ applicationId: existing.id }, "join request for someone who already has an open application, ignoring");
        return;
      }
      const blacklisted = repo.findBlacklisted({ phone });
      if (blacklisted) {
        const app = repo.createApplication({
          groupJid: event.groupJid,
          requesterJid: event.requesterJid,
          phone,
          state: "REJECTED",
          actor: "bot",
          detail: `Blacklisted phone (${blacklisted.reason ?? "no reason given"}). Rejected without a message. Source: ${source}.`,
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
      const { settings } = this.deps;
      const delaySec = pick(settings.timing().introDelaySec, this.random);
      repo.enqueue({
        kind: "intro",
        toJid: app.requesterJid,
        body: introMessage(settings.groupName(), renderForm(settings.formFields())),
        applicationId: app.id,
        notBefore: new Date(repo.now().getTime() + delaySec * 1000).toISOString(),
      });
      repo.addEvent(app.id, "bot", "intro_queued", "Intro message queued");
      logger.info({ applicationId: app.id, requester: app.requesterJid, hasPhone: !!phone }, "new application");
      return;
    }

    const existing = found && sameGroup(found.groupJid, event.groupJid) ? found : undefined;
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
    const app = repo.findOpenApplication([msg.fromJid, msg.altJid], phone);
    if (!app) return;
    if (!app.phone && phone) repo.updateApplication(app.id, { phone });

    repo.addMessage(app.id, "in", storableMessage(msg.text));

    if (app.state === "WAITING_REPLY") {
      const quietMin = pick(settings.timing().quietMin, this.random);
      repo.updateApplication(app.id, {
        quietUntil: new Date(repo.now().getTime() + quietMin * 60_000).toISOString(),
        ...(app.repliedAt ? {} : { repliedAt: repo.now().toISOString() }),
      });
      return;
    }

    // Already in review: fill only fields that are still empty.
    const reading = readForm(storableMessage(msg.text), settings.formFields(), localYear(repo.now(), config.TZ));
    const filled = Object.keys(reading.answers).filter((id) => app.answers[id] === undefined);
    if (filled.length === 0) return;
    const answers = { ...app.answers };
    const sources = { ...app.answerSources };
    for (const id of filled) {
      answers[id] = reading.answers[id] as Answer;
      sources[id] = { from: "message", at: repo.now().toISOString() };
    }
    const fields = this.answerFields(answers, sources);
    if (await this.rejectIfBlacklisted(app, phone, fields.andrewId ?? null, fields)) return;
    repo.updateApplication(app.id, fields);
    repo.addEvent(app.id, "bot", "fields_filled", `${filled.length} empty field(s) filled from a later message`);
  }

  /**
   * Applicants whose quiet period ended: read their fields from the whole
   * conversation, move them to Needs review, and send "received".
   * Called every few seconds by a timer.
   */
  async processQuiet(): Promise<number> {
    const { repo, config, settings } = this.deps;
    let moved = 0;
    for (const app of repo.listQuietDone()) {
      if (this.inFlight.has(app.id)) continue;
      const texts = repo.listMessages(app.id).filter((m) => m.direction === "in").map((m) => m.text);
      const fieldsList = settings.formFields();
      const read = readConversation(texts, fieldsList, localYear(repo.now(), config.TZ));
      const answers = { ...app.answers, ...read };
      const sources: Record<string, AnswerSource> = { ...app.answerSources };
      for (const id of Object.keys(read)) sources[id] = { from: "message", at: repo.now().toISOString() };
      const fields = this.answerFields(answers, sources);
      const update = { ...fields, quietUntil: null };
      if (await this.rejectIfBlacklisted(app, app.phone ?? undefined, fields.andrewId ?? null, update)) continue;
      const found = Object.keys(read).length;
      repo.transition(app.id, "NEEDS_REVIEW", {
        actor: "bot",
        action: "replied",
        detail: `Reply received: ${found} of ${fieldsList.length} field(s) read from the messages`,
        fields: update,
      });
      repo.enqueue({ kind: "received", toJid: app.requesterJid, body: RECEIVED_MESSAGE, applicationId: app.id });
      this.deps.logger.info({ applicationId: app.id, fieldsRead: found }, "reply received, moved to review");
      moved++;
    }
    return moved;
  }

  /** Answers plus the name / Andrew ID / year columns derived from them. */
  private answerFields(answers: Record<string, Answer>, sources: Record<string, AnswerSource>): ApplicationUpdate {
    const p = primaryValues(answers, this.deps.settings.formFields());
    return { answers, answerSources: sources, name: p.name, andrewId: p.andrewId, gradYear: p.gradYear };
  }

  /** Blacklisted phone or Andrew ID: save what we read, reject in WhatsApp, no message. */
  private async rejectIfBlacklisted(
    app: Application,
    phone: string | undefined,
    andrewId: string | null | undefined,
    fields: ApplicationUpdate,
  ): Promise<boolean> {
    const blacklisted = this.deps.repo.findBlacklisted({ phone: phone ?? app.phone, andrewId });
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
      const app = this.deps.repo.findOpenApplication([p.jid, p.altJid], phone);
      if (!app || !sameGroup(app.groupJid, event.groupJid) || this.inFlight.has(app.id)) continue;
      this.safeTransition(app.id, "APPROVED", "whatsapp", "approved_in_whatsapp", "Joined the group (approved by an admin inside WhatsApp)");
    }
  }

  // ── Reconcile with WhatsApp's list of pending requests ───────────────────

  /**
   * Create applications for requests we missed while offline, and close open
   * applications whose request is no longer pending (approved or handled in WhatsApp).
   */
  async reconcile(): Promise<ReconcileResult> {
    const { repo, wa, logger } = this.deps;
    const result: ReconcileResult = { created: 0, cancelled: 0, approved: 0 };
    const group = this.deps.settings.groupJid();
    if (!group) {
      logger.warn("reconcile skipped: no group chosen yet (dashboard /settings)");
      return result;
    }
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
      logger.error({ err }, "reconcile skipped: could not read the group from WhatsApp");
      return result;
    }

    for (const p of pending) {
      const phone = phoneFromPnJid(p.altJid) ?? phoneFromPnJid(p.jid);
      if (repo.findOpenApplication([p.jid, p.altJid], phone)) continue;
      await this.handleJoinRequest({ groupJid: group, requesterJid: p.jid, phoneJid: p.altJid, action: "created" }, "reconcile");
      if (repo.findOpenApplication([p.jid, p.altJid], phone)) result.created++;
    }

    // Only this group's applications: open ones from a previously guarded group are left alone.
    for (const app of repo.listOpenApplications()) {
      if (!sameGroup(app.groupJid, group) || pending.some((p) => matches(app, p))) continue;
      const outcome = await this.settleHandledInWhatsApp(app.id, members);
      if (outcome === "approved") result.approved++;
      if (outcome === "cancelled") result.cancelled++;
    }
    logger.info(result, "reconcile done");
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
    opts: { actor: Actor; action: string; detail?: string | null; note?: string | null },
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
