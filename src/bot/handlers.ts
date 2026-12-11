// What the bot does when something happens in WhatsApp.
// All WhatsApp access goes through the WhatsApp interface, so this is tested with the fake.
import type { Config } from "../config.ts";
import { capRawReply, describeFields, FIELDS, MAX_REASKS, parseReply, type Field } from "../core/parser.ts";
import { isOpen, TRANSITIONS, type Actor, type State } from "../core/states.ts";
import { localYear } from "../core/time.ts";
import { TransitionError, type Application, type Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import { introMessage, reaskMessage, RECEIVED_MESSAGE } from "./messages.ts";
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
  config: Pick<Config, "GROUP_JID" | "GROUP_NAME" | "TZ">;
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

export class Bot {
  private readonly deps: BotDeps;
  private readonly sleep: (ms: number) => Promise<void>;
  /**
   * Applications the bot is approving/rejecting right now. WhatsApp echoes our own
   * actions back as events; while an action is in flight we ignore those echoes.
   */
  private readonly inFlight = new Set<number>();

  constructor(deps: BotDeps) {
    this.deps = deps;
    this.sleep = deps.sleep ?? realSleep;
  }

  private isOurGroup(groupJid: string): boolean {
    return normalizeJid(groupJid) === normalizeJid(this.deps.config.GROUP_JID);
  }

  // ── Join requests ────────────────────────────────────────────────────────

  async handleJoinRequest(event: JoinRequestEvent, source = "event"): Promise<void> {
    const { repo, logger } = this.deps;
    if (!this.isOurGroup(event.groupJid)) return;

    const phone = phoneFromPnJid(event.phoneJid) ?? (await this.deps.wa.phoneForJid(event.requesterJid));
    const existing = repo.findOpenApplication([event.requesterJid, event.phoneJid], phone);

    if (event.action === "created") {
      if (existing) {
        if (!existing.phone && phone) repo.updateApplication(existing.id, { phone });
        logger.info({ applicationId: existing.id }, "join request for someone who already has an open application, ignoring");
        return;
      }
      const blacklisted = repo.findBlacklisted({ phone });
      if (blacklisted) {
        const app = repo.createApplication({
          groupJid: this.deps.config.GROUP_JID,
          requesterJid: event.requesterJid,
          phone,
          state: "REJECTED",
          actor: "bot",
          detail: `Blacklisted phone (${blacklisted.reason ?? "no reason given"}). Rejected without a message. Source: ${source}.`,
        });
        const result = await this.deps.wa.updateJoinRequest(this.deps.config.GROUP_JID, app.requesterJid, "reject").catch((err: unknown) => ({
          ok: false as const,
          gone: false,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (!result.ok) repo.addEvent(app.id, "bot", "whatsapp_error", `Could not reject in WhatsApp: ${result.error}`);
        logger.info({ applicationId: app.id }, "blacklisted requester rejected");
        return;
      }
      const app = repo.createApplication({
        groupJid: this.deps.config.GROUP_JID,
        requesterJid: event.requesterJid,
        phone,
        state: "WAITING_REPLY",
        actor: "bot",
        detail: `New join request. Source: ${source}.`,
      });
      repo.enqueue({ kind: "intro", toJid: app.requesterJid, body: introMessage(this.deps.config.GROUP_NAME), applicationId: app.id });
      repo.addEvent(app.id, "bot", "intro_queued", "Intro message queued");
      logger.info({ applicationId: app.id, requester: app.requesterJid, hasPhone: !!phone }, "new application");
      return;
    }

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
        list = await this.deps.wa.listGroupMembers(this.deps.config.GROUP_JID);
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

  // ── Private messages (replies) ───────────────────────────────────────────

  /**
   * A private text message. Only replies from people whose application is
   * WAITING_REPLY are used; everything else is ignored.
   */
  async handleText(msg: IncomingText): Promise<void> {
    const { repo, wa, config, logger } = this.deps;
    const own = wa.ownJids().map(normalizeJid);
    if (own.includes(normalizeJid(msg.fromJid))) return;

    const phone = phoneFromPnJid(msg.altJid) ?? phoneFromPnJid(msg.fromJid);
    const app = repo.findOpenApplication([msg.fromJid, msg.altJid], phone);
    if (!app || app.state !== "WAITING_REPLY" || this.inFlight.has(app.id)) return;
    if (!app.phone && phone) repo.updateApplication(app.id, { phone });

    const parsed = parseReply(msg.text, localYear(repo.now(), config.TZ));
    // Keep valid fields from earlier replies, so people can fix just what was wrong.
    const name = parsed.name ?? app.name;
    const andrewId = parsed.andrewId ?? app.andrewId;
    const gradYear = parsed.gradYear ?? app.gradYear;
    const have: Record<Field, unknown> = { name, andrewId, gradYear };
    const missing = FIELDS.filter((f) => have[f] === null || have[f] === undefined);
    const fields = { name, andrewId, gradYear, rawReply: capRawReply(msg.text), repliedAt: repo.now().toISOString() };

    const blacklisted = repo.findBlacklisted({ phone: phone ?? app.phone, andrewId });
    if (blacklisted) {
      repo.updateApplication(app.id, fields);
      const result = await this.decide(app.id, "reject", "REJECTED", {
        actor: "bot",
        action: "blacklisted",
        detail: `Blacklisted ${blacklisted.kind === "phone" ? "phone" : "Andrew ID"} (${blacklisted.reason ?? "no reason given"}). Rejected without a message.`,
      });
      if (!result.ok) logger.warn({ applicationId: app.id, error: result.error }, "could not reject blacklisted applicant");
      return;
    }

    if (missing.length > 0 && app.reaskCount < MAX_REASKS) {
      repo.updateApplication(app.id, { ...fields, reaskCount: app.reaskCount + 1 });
      repo.enqueue({ kind: "reask", toJid: msg.fromJid, body: reaskMessage(describeFields(missing)), applicationId: app.id });
      repo.addEvent(app.id, "bot", "reask", `Could not read: ${missing.join(", ")}. Re-ask ${app.reaskCount + 1} of ${MAX_REASKS} queued.`);
      return;
    }

    const detail =
      missing.length === 0
        ? "Valid reply received"
        : `Reply still incomplete after ${MAX_REASKS} re-asks (missing: ${missing.join(", ")}). Moved to review so a human can look.`;
    repo.transition(app.id, "NEEDS_REVIEW", { actor: "bot", action: "replied", detail, fields });
    repo.enqueue({ kind: "received", toJid: msg.fromJid, body: RECEIVED_MESSAGE, applicationId: app.id });
    logger.info({ applicationId: app.id, complete: missing.length === 0 }, "reply received");
  }

  // ── People added to the group ────────────────────────────────────────────

  async handleParticipantsAdded(event: ParticipantsAddedEvent): Promise<void> {
    if (!this.isOurGroup(event.groupJid)) return;
    for (const p of event.participants) {
      const phone = phoneFromPnJid(p.altJid) ?? phoneFromPnJid(p.jid);
      const app = this.deps.repo.findOpenApplication([p.jid, p.altJid], phone);
      if (!app || this.inFlight.has(app.id)) continue;
      this.safeTransition(app.id, "APPROVED", "whatsapp", "approved_in_whatsapp", "Joined the group (approved by an admin inside WhatsApp)");
    }
  }

  // ── Reconcile with WhatsApp's list of pending requests ───────────────────

  /**
   * Create applications for requests we missed while offline, and close open
   * applications whose request is no longer pending (approved or handled in WhatsApp).
   */
  async reconcile(): Promise<ReconcileResult> {
    const { repo, wa, config, logger } = this.deps;
    const result: ReconcileResult = { created: 0, cancelled: 0, approved: 0 };
    if (!wa.isConnected()) {
      logger.warn("reconcile skipped: WhatsApp is not connected");
      return result;
    }
    let pending: Person[];
    let members: Person[];
    try {
      pending = await wa.listJoinRequests(config.GROUP_JID);
      members = await wa.listGroupMembers(config.GROUP_JID);
    } catch (err) {
      logger.error({ err }, "reconcile skipped: could not read the group from WhatsApp");
      return result;
    }

    for (const p of pending) {
      const phone = phoneFromPnJid(p.altJid) ?? phoneFromPnJid(p.jid);
      if (repo.findOpenApplication([p.jid, p.altJid], phone)) continue;
      await this.handleJoinRequest({ groupJid: config.GROUP_JID, requesterJid: p.jid, phoneJid: p.altJid, action: "created" }, "reconcile");
      if (repo.findOpenApplication([p.jid, p.altJid], phone)) result.created++;
    }

    for (const app of repo.listOpenApplications()) {
      if (pending.some((p) => matches(app, p))) continue;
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
    const { repo, wa, config } = this.deps;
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
        result = await wa.updateJoinRequest(config.GROUP_JID, app.requesterJid, decision);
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
