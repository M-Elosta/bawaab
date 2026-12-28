// Sends queued messages one at a time, with a random gap since the previous
// message (a fresh value each time), and at most the daily cap per day (local day).
// Messages are stored in the outbox table first, so a restart loses nothing.
// Right before a send the row is marked as being sent, and sent_at is set right
// after; a row still marked after a crash is never sent again (it may have arrived).
//
// Sending rules: nothing goes out during the quiet hours. Warm messages (replies
// to someone who wrote to the bot) wait a short random delay and go first; one
// held by the quiet hours goes at its own random time after they end. Cold
// messages (intros, reminders) keep a long random gap between them.
import type { Config } from "../config.ts";
import { gaussianBetween, pick, type Timing } from "../core/timing.ts";
import { inQuietHours, nextSendTime, quietHoursEnd, typingMs } from "../core/sending.ts";
import { localDate, startOfLocalDay } from "../core/time.ts";
import type { OutboxMessage, Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import type { WhatsApp } from "./whatsapp.ts";

export const MAX_SEND_ATTEMPTS = 5;
/** The first wait after a failed send; it doubles with each failure. */
export const FAIL_BACKOFF_MS = 10 * 60_000;

export type OutboxStep = "sent" | "idle" | "waiting" | "quiet" | "paused" | "held" | "capped" | "offline" | "failed" | "skipped";

/** Meta key: cold messages may not go before this time (set after each cold send, and when a pause ends). */
export const NEXT_COLD_KEY = "next_cold_at";
/** Meta key: warm messages may not go before this time (3 to 20 minutes after the last one, and when a pause ends). */
export const NEXT_WARM_KEY = "next_warm_at";
/** Meta keys: set while sending is blocked (all messages / cold ones), so the end of the block is noticed. */
const BLOCKED_KEY = "outbox_blocked";
const COLD_BLOCKED_KEY = "outbox_cold_blocked";
/** Why a message left marked as being sent (crash or restart) was given up on. */
export const INTERRUPTED_ERROR =
  "Interrupted while sending (restart or crash). Not sent again, so it can't arrive twice. Check the chat in WhatsApp, and send it from the applicant's page if it never arrived.";
/** A message that has been sendable for longer than this gets a fresh delay instead of going right away. */
export const STALE_MS = 60 * 60_000;

/**
 * What the anti-ban protections (src/protection.ts) say about sending right now.
 * Without a guard, the outbox only follows the timing settings.
 */
export interface SendGuard {
  /** Why all sending is paused right now, or undefined. */
  pausedReason(): string | undefined;
  /** Multiply every gap by this (2 at medium ban risk). */
  gapMultiplier(): number;
  /** Cold messages wait until this time (reach-out lock), or undefined. */
  coldBlockedUntil(): Date | undefined;
  /** Every message waits until this time (the random wait after a connect or restart), or undefined. */
  allBlockedUntil?(): Date | undefined;
  /** A send failed: a warning sign for the ban-risk score. */
  onSendFailed?(error: string): void;
  /** Openers (first messages to strangers) wait until then: today's limit, or too few replies. */
  openersBlockedUntil?(timing: Timing, tz: string): Date | undefined;
}

/** Random whole number of milliseconds between min and max seconds (bell curve, clamped). Pure. */
export function pickDelayMs(minSec: number, maxSec: number, random: () => number = Math.random): number {
  return Math.round(gaussianBetween(minSec, maxSec, random) * 1000);
}

/** Messages sent today, counted from local midnight in the display time zone. */
export function sentTodayCount(repo: Repo, tz: string): number {
  return repo.countSentSince(startOfLocalDay(localDate(repo.now(), tz), tz).toISOString());
}

// Messages that only make sense while the applicant still owes us a reply.
const NEEDS_WAITING_REPLY = new Set(["intro", "reminder", "reask", "opener", "form"]);
// Messages to an applicant: saved to their conversation once sent.
const CONVERSATION_KINDS = new Set(["intro", "reminder", "reask", "received", "message", "approved", "rejected", "expired", "also_received", "opener", "form"]);

export interface OutboxDeps {
  repo: Repo;
  wa: WhatsApp;
  config: Pick<Config, "TZ">;
  /** Timing settings (gap, daily cap), read before every send. */
  settings: { timing(): Timing; dailyCap?(): number };
  logger: Logger;
  guard?: SendGuard | undefined;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export class OutboxWorker {
  private readonly deps: OutboxDeps;
  private readonly sleep: (ms: number) => Promise<void>;
  private stopped = false;
  private wake: (() => void) | undefined;

  constructor(deps: OutboxDeps) {
    this.deps = deps;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    }));
  }

  /** Sent today, counted from local midnight. */
  sentToday(): number {
    return sentTodayCount(this.deps.repo, this.deps.config.TZ);
  }

  /** When cold messages may go again: after the cold gap and any hold from the guard. */
  private coldAllowedFrom(): Date | undefined {
    return coldAllowedFrom(this.deps.repo, this.deps.guard);
  }

  private coldAllowedNow(): boolean {
    const from = this.coldAllowedFrom();
    return !from || from.getTime() <= this.deps.repo.now().getTime();
  }

  private warmAllowedNow(): boolean {
    const from = warmAllowedFrom(this.deps.repo, this.deps.guard);
    return !from || from.getTime() <= this.deps.repo.now().getTime();
  }

  /** Why nothing may go out right now (any message), or undefined. */
  private blocked(timing: Timing): OutboxStep | undefined {
    const { repo, config, guard, wa, settings } = this.deps;
    const now = repo.now();
    if (inQuietHours(now, config.TZ, timing.quietHours)) return "quiet";
    if (guard?.pausedReason()) return "paused";
    const hold = guard?.allBlockedUntil?.();
    if (hold && hold.getTime() > now.getTime()) return "held";
    const cap = settings.dailyCap?.() ?? timing.maxPerDay;
    if (this.sentToday() >= cap) {
      repo.setMeta("cap_hit_on", localDate(now, config.TZ));
      return "capped";
    }
    if (!wa.isConnected()) return "offline";
    return undefined;
  }

  /**
   * A block just ended (quiet hours, a pause, the hold after a connect, the daily
   * cap, being offline, or for cold messages a reach-out lock): what was waiting
   * never goes out together. The first cold message goes at a random time in the
   * next few hours (then the cold gap after each one), replies 3 to 20 minutes apart.
   */
  private release(timing: Timing, coldOnly: boolean): void {
    const { repo, logger } = this.deps;
    const now = repo.now().getTime();
    const later = (key: string, ms: number) => {
      const current = repo.getMeta(key);
      const at = Math.max(current ? new Date(current).getTime() : 0, now + ms);
      repo.setMeta(key, new Date(at).toISOString());
      return at;
    };
    const cold = later(NEXT_COLD_KEY, pick(timing.releaseColdMin, this.deps.random) * 60_000);
    const warm = coldOnly ? undefined : later(NEXT_WARM_KEY, pick(timing.warmDelayMin, this.deps.random) * 60_000);
    logger.info({ firstCold: new Date(cold).toISOString(), firstWarm: warm ? new Date(warm).toISOString() : undefined }, "sending resumes slowly after a pause");
  }

  /**
   * Replies held by the quiet hours don't all go when they end: each gets its own
   * random time after they end (08:00 to 11:00 by default, like openers and
   * decisions), and then the usual 3 to 20 minutes between replies still applies.
   * A reply already moved keeps its time, so this changes nothing on later steps.
   */
  private spreadNightReplies(timing: Timing): void {
    const { repo, config } = this.deps;
    const quietEnd = quietHoursEnd(repo.now(), config.TZ, timing.quietHours);
    if (!quietEnd) return;
    for (const m of repo.listUnsentWarm(MAX_SEND_ATTEMPTS)) {
      const at = new Date(m.notBefore ?? m.createdAt).getTime();
      if (at >= quietEnd.getTime()) continue;
      const minutes = Math.max(1, pick(timing.morningMin, this.deps.random));
      repo.setOutboxNotBefore(m.id, new Date(quietEnd.getTime() + minutes * 60_000).toISOString());
    }
  }

  /** When the next message may go out (ignoring the short gap and the daily cap), or undefined. */
  nextDueAt(): Date | undefined {
    return nextDueAt(this.deps.repo, this.deps.settings.timing(), this.deps.config.TZ, this.deps.guard);
  }

  /** Do one step: wait the random delay, then send the next queued message (if allowed). */
  async step(): Promise<OutboxStep> {
    const { repo, wa, config, settings, logger, guard } = this.deps;
    const timing = settings.timing();
    this.settleInterrupted();
    // Warm messages get their short random delay the first time the outbox sees them.
    repo.scheduleWarm(MAX_SEND_ATTEMPTS, () => pick(timing.warmDelayMin, this.deps.random) * 60_000);
    if (repo.countUnsent(MAX_SEND_ATTEMPTS) === 0) return "idle";

    // Blocked: remember it, so the end of the block spreads out what waited.
    const block = this.blocked(timing);
    if (block) {
      repo.setMeta(BLOCKED_KEY, "1");
      if (block === "quiet") this.spreadNightReplies(timing);
      return block;
    }
    if (repo.getMeta(BLOCKED_KEY)) {
      repo.deleteMeta(BLOCKED_KEY);
      repo.deleteMeta(COLD_BLOCKED_KEY);
      this.release(timing, false);
    }
    const lock = guard?.coldBlockedUntil();
    const openersBlocked = guard?.openersBlockedUntil?.(timing, config.TZ);
    const openersAllowed = !openersBlocked || openersBlocked.getTime() <= repo.now().getTime();
    if ((lock && lock.getTime() > repo.now().getTime()) || !openersAllowed) repo.setMeta(COLD_BLOCKED_KEY, "1");
    else if (repo.getMeta(COLD_BLOCKED_KEY)) {
      repo.deleteMeta(COLD_BLOCKED_KEY);
      this.release(timing, true);
    }

    // Sendable for over an hour (beyond its own pacing): a fresh delay instead of going right away.
    for (let i = 0; ; i++) {
      const first = repo.nextUnsent(MAX_SEND_ATTEMPTS, this.coldAllowedNow(), this.warmAllowedNow(), openersAllowed);
      if (!first) return "waiting";
      const sendableSince = Math.max(
        new Date(first.notBefore ?? first.createdAt).getTime(),
        (first.cold ? this.coldAllowedFrom() : warmAllowedFrom(repo, guard))?.getTime() ?? 0,
      );
      if (repo.now().getTime() - sendableSince <= STALE_MS || i >= 50) break;
      const range = first.cold ? timing.releaseColdMin : timing.warmDelayMin;
      // At least a minute, so the message is no longer due right now.
      const delayMs = Math.max(60_000, pick(range, this.deps.random) * 60_000);
      repo.setOutboxNotBefore(first.id, new Date(repo.now().getTime() + delayMs).toISOString());
      logger.info({ outboxId: first.id }, "message waited over an hour: fresh delay");
    }

    // Keep a random gap since the last message we sent (doubled at medium ban risk).
    const multiplier = guard?.gapMultiplier() ?? 1;
    const gapMs = pick(timing.gapSec, this.deps.random) * 1000 * multiplier;
    const last = repo.lastSentAt();
    const waitMs = last ? Math.max(0, gapMs - (repo.now().getTime() - new Date(last).getTime())) : 0;
    if (waitMs > 0) await this.sleep(waitMs);
    if (this.stopped) return "idle"; // stop() was called during the pause

    // Look again: things may have changed during the pause.
    const again = this.blocked(timing);
    if (again) {
      repo.setMeta(BLOCKED_KEY, "1");
      return again;
    }
    const msg = repo.nextUnsent(MAX_SEND_ATTEMPTS, this.coldAllowedNow(), this.warmAllowedNow(), openersAllowed);
    if (!msg) return "waiting";

    if (msg.applicationId !== null && NEEDS_WAITING_REPLY.has(msg.kind)) {
      const app = repo.getApplication(msg.applicationId);
      if (!app || app.state !== "WAITING_REPLY") {
        repo.deleteOutbox(msg.id);
        repo.addEvent(msg.applicationId, "bot", "message_dropped", `Did not send the ${msg.kind} message: application is ${app?.state ?? "gone"}`);
        return "skipped";
      }
    }

    // Show "typing..." for about as long as a person would take to type it.
    await this.typing(msg.toJid, true);
    await this.sleep(typingMs(msg.body));
    await this.typing(msg.toJid, false);

    // Look once more right before sending: sending may have been switched off or
    // paused, or the message cancelled, while "typing..." showed.
    const late = this.lateCheck(msg, timing, openersAllowed);
    if (late) return late;

    // Marked as being sent first: if the process dies after WhatsApp has it but
    // before it's recorded as sent, it is never sent a second time (see settleInterrupted).
    if (!repo.claimSending(msg.id)) {
      logger.info({ outboxId: msg.id }, "message changed while typing: not sent");
      return "skipped";
    }
    try {
      await wa.sendText(msg.toJid, msg.body);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      guard?.onSendFailed?.(error);
      // Not again right away: each try shows "typing..." to them again and counts as a
      // warning sign. 10 minutes, then 20, 40, 80 (capped at 6 hours).
      const backoffMs = Math.min(FAIL_BACKOFF_MS * 2 ** msg.attempts, 6 * 3_600_000);
      repo.markFailed(msg.id, error, new Date(repo.now().getTime() + backoffMs).toISOString());
      if (msg.applicationId !== null) repo.addEvent(msg.applicationId, "bot", "message_failed", `${msg.kind}: ${error}`);
      logger.warn({ outboxId: msg.id, attempts: msg.attempts + 1, error }, "send failed");
      return "failed";
    }

    // Everything that follows a send is recorded together, or not at all.
    repo.inTransaction(() => this.recordSent(msg, timing, multiplier));
    logger.info({ outboxId: msg.id, kind: msg.kind }, "message sent");
    return "sent";
  }

  /** The message is with WhatsApp: mark it sent and update its application. */
  private recordSent(msg: OutboxMessage, timing: Timing, multiplier: number): void {
    const { repo } = this.deps;
    repo.markSent(msg.id);
    if (msg.cold) {
      const coldGapMs = pick(timing.coldGapMin, this.deps.random) * 60_000 * multiplier;
      repo.setMeta(NEXT_COLD_KEY, new Date(repo.now().getTime() + coldGapMs).toISOString());
    } else {
      // Replies are never closer than the warm delay (3 to 20 minutes) to each other.
      const warmGapMs = pick(timing.warmDelayMin, this.deps.random) * 60_000 * multiplier;
      repo.setMeta(NEXT_WARM_KEY, new Date(repo.now().getTime() + warmGapMs).toISOString());
    }
    if (msg.applicationId !== null) {
      const now = repo.now().toISOString();
      if (msg.kind === "intro" || msg.kind === "form" || msg.kind === "also_received") repo.updateApplication(msg.applicationId, { introSentAt: now });
      if (msg.kind === "opener") {
        repo.updateApplication(msg.applicationId, { openerSentAt: now });
        repo.markOpenerSentForPerson(msg.toJid); // their other waiting applications (one private chat)
      }
      if (msg.kind === "reminder") {
        const app = repo.getApplication(msg.applicationId);
        repo.updateApplication(msg.applicationId, { reminderSentAt: now, reminderCount: (app?.reminderCount ?? 0) + 1 });
      }
      if (CONVERSATION_KINDS.has(msg.kind)) repo.addMessage(msg.applicationId, "out", msg.body);
      repo.addEvent(msg.applicationId, "bot", "message_sent", `${msg.kind} message sent`);
    }
  }

  /**
   * After "typing...", right before the send: anything that would have stopped the
   * message earlier stops it now too. Undefined: it may go.
   */
  private lateCheck(msg: OutboxMessage, timing: Timing, openersAllowed: boolean): OutboxStep | undefined {
    const { repo, logger } = this.deps;
    if (this.stopped) return "idle";
    const block = this.blocked(timing);
    if (block) {
      repo.setMeta(BLOCKED_KEY, "1");
      logger.info({ outboxId: msg.id, block }, "sending stopped while typing: message waits");
      return block;
    }
    const current = repo.getOutbox(msg.id);
    if (!current || current.sentAt !== null || current.cancelledAt !== null) return "skipped";
    if (msg.cold ? !this.coldAllowedNow() : !this.warmAllowedNow()) return "waiting";
    if (msg.kind === "opener" && !openersAllowed) return "waiting";
    if (msg.applicationId !== null && NEEDS_WAITING_REPLY.has(msg.kind)) {
      const app = repo.getApplication(msg.applicationId);
      if (!app || app.state !== "WAITING_REPLY") {
        repo.deleteOutbox(msg.id);
        repo.addEvent(msg.applicationId, "bot", "message_dropped", `Did not send the ${msg.kind} message: application is ${app?.state ?? "gone"}`);
        return "skipped";
      }
    }
    return undefined;
  }

  /**
   * A message still marked as being sent from before (a crash or restart between
   * handing it to WhatsApp and recording it) may already have arrived. It is never
   * sent again on its own: it shows as failed on Status, so someone can check.
   */
  private settleInterrupted(): void {
    const { repo, logger } = this.deps;
    for (const m of repo.settleInterruptedSends(MAX_SEND_ATTEMPTS, INTERRUPTED_ERROR)) {
      logger.warn({ outboxId: m.id, kind: m.kind }, "send was interrupted: not sent again, it may already have arrived");
      if (m.applicationId !== null) repo.addEvent(m.applicationId, "bot", "message_failed", `${m.kind}: ${INTERRUPTED_ERROR}`);
    }
  }

  /** "typing..." on or off. A failure here never stops the message itself. */
  private async typing(toJid: string, on: boolean): Promise<void> {
    try {
      await this.deps.wa.sendTyping(toJid, on);
    } catch (err) {
      this.deps.logger.debug({ err: err instanceof Error ? err.message : String(err) }, "could not show typing");
    }
  }

  /** Run forever (until stop()). */
  async run(): Promise<void> {
    this.stopped = false;
    while (!this.stopped) {
      let result: OutboxStep;
      try {
        result = await this.step();
      } catch (err) {
        this.deps.logger.error({ err }, "outbox error");
        result = "failed";
      }
      if (this.stopped) break;
      if (result === "waiting" || result === "quiet" || result === "paused" || result === "held" || result === "capped") {
        // Sleep until the next message is due, checking at least once a minute.
        const due = this.nextDueAt();
        const ms = due ? due.getTime() - this.deps.repo.now().getTime() : 60_000;
        await this.sleep(Math.min(60_000, Math.max(1_000, ms)));
      } else if (result === "idle" || result === "offline") await this.sleep(5_000);
      else if (result === "failed") await this.sleep(30_000);
    }
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }
}

/** The latest of these times (ignoring missing and invalid ones), or undefined. */
export function latest(times: (Date | undefined)[]): Date | undefined {
  const valid = times.filter((d): d is Date => !!d && !Number.isNaN(d.getTime()));
  return valid.length ? valid.reduce((a, b) => (b > a ? b : a)) : undefined;
}

function metaDate(repo: Repo, key: string): Date | undefined {
  const v = repo.getMeta(key);
  return v ? new Date(v) : undefined;
}

/** When cold messages may go again: the latest of the cold gap, the reach-out lock and the hold. */
export function coldAllowedFrom(repo: Repo, guard?: SendGuard): Date | undefined {
  return latest([metaDate(repo, NEXT_COLD_KEY), guard?.coldBlockedUntil(), guard?.allBlockedUntil?.()]);
}

/** When warm messages may go again: after the last one's spacing and the hold. */
export function warmAllowedFrom(repo: Repo, guard?: SendGuard): Date | undefined {
  return latest([metaDate(repo, NEXT_WARM_KEY), guard?.allBlockedUntil?.()]);
}

/**
 * When the next queued message may go out: its own time, the cold gap and holds,
 * then the quiet hours. Undefined when nothing is waiting or sending is paused.
 * Ignores the short gap between messages and the daily cap. Used by the worker and the Status page.
 */
export function nextDueAt(repo: Repo, timing: Timing, tz: string, guard?: SendGuard): Date | undefined {
  if (guard?.pausedReason()) return undefined;
  // Openers held back (today's limit, too few replies): cold messages wait with them.
  const openers = guard?.openersBlockedUntil?.(timing, tz);
  const at = (iso: string | undefined) => (iso ? new Date(iso) : undefined);
  const warmEarliest = at(repo.earliestUnsent(MAX_SEND_ATTEMPTS, false));
  return nextSendTime({
    now: repo.now(),
    tz,
    quiet: timing.quietHours,
    warmDue: warmEarliest ? latest([warmEarliest, warmAllowedFrom(repo, guard)]) : undefined,
    coldDue: at(repo.earliestUnsent(MAX_SEND_ATTEMPTS, true)),
    coldAllowedFrom: latest([coldAllowedFrom(repo, guard), openers]),
  });
}
