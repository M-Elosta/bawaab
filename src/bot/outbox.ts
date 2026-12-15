// Sends queued messages one at a time, with a random gap since the previous
// message (a fresh value each time), and at most the daily cap per day (local day).
// Messages are stored in the outbox table first, so a restart loses nothing,
// and sent_at is set right after a successful send, so nothing is sent twice.
//
// Sending rules: nothing goes out during the quiet hours. Warm messages (replies
// to someone who wrote to the bot) wait a short random delay and go first. Cold
// messages (intros, reminders) keep a long random gap between them.
import type { Config } from "../config.ts";
import { gaussianBetween, pick, type Timing } from "../core/timing.ts";
import { inQuietHours, nextSendTime, typingMs } from "../core/sending.ts";
import { localDate, startOfLocalDay } from "../core/time.ts";
import type { Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import type { WhatsApp } from "./whatsapp.ts";

export const MAX_SEND_ATTEMPTS = 5;

export type OutboxStep = "sent" | "idle" | "waiting" | "quiet" | "paused" | "capped" | "offline" | "failed" | "skipped";

/** Meta key: cold messages may not go before this time (set after each cold send). */
export const NEXT_COLD_KEY = "next_cold_at";

/**
 * What the anti-ban protections (src/protection.ts) say about sending right now.
 * Without a guard, the outbox only follows the timing settings.
 */
export interface SendGuard {
  /** Why all sending is paused right now, or undefined. */
  pausedReason(): string | undefined;
  /** Multiply every gap by this (2 at medium ban risk). */
  gapMultiplier(): number;
  /** Cold messages wait until this time (reach-out lock, after a reconnect), or undefined. */
  coldBlockedUntil(): Date | undefined;
  /** A send failed: a warning sign for the ban-risk score. */
  onSendFailed?(error: string): void;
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
const NEEDS_WAITING_REPLY = new Set(["intro", "reminder", "reask"]);
// Messages to an applicant: saved to their conversation once sent.
const CONVERSATION_KINDS = new Set(["intro", "reminder", "reask", "received", "message", "approved", "rejected", "expired", "also_received"]);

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

  /** When the next message may go out (ignoring the short gap and the daily cap), or undefined. */
  nextDueAt(): Date | undefined {
    return nextDueAt(this.deps.repo, this.deps.settings.timing(), this.deps.config.TZ, this.deps.guard);
  }

  /** Do one step: wait the random delay, then send the next queued message (if allowed). */
  async step(): Promise<OutboxStep> {
    const { repo, wa, config, settings, logger, guard } = this.deps;
    const timing = settings.timing();
    // Warm messages get their short random delay the first time the outbox sees them.
    repo.scheduleWarm(MAX_SEND_ATTEMPTS, () => pick(timing.warmDelayMin, this.deps.random) * 60_000);
    if (repo.countUnsent(MAX_SEND_ATTEMPTS) === 0) return "idle";
    if (inQuietHours(repo.now(), config.TZ, timing.quietHours)) return "quiet";
    if (guard?.pausedReason()) return "paused";
    if (!repo.nextUnsent(MAX_SEND_ATTEMPTS, this.coldAllowedNow())) return "waiting";
    const cap = settings.dailyCap?.() ?? timing.maxPerDay;
    if (this.sentToday() >= cap) {
      repo.setMeta("cap_hit_on", localDate(repo.now(), config.TZ));
      return "capped";
    }
    if (!wa.isConnected()) return "offline";

    // Keep a random gap since the last message we sent (doubled at medium ban risk).
    const multiplier = guard?.gapMultiplier() ?? 1;
    const gapMs = pick(timing.gapSec, this.deps.random) * 1000 * multiplier;
    const last = repo.lastSentAt();
    const waitMs = last ? Math.max(0, gapMs - (repo.now().getTime() - new Date(last).getTime())) : 0;
    if (waitMs > 0) await this.sleep(waitMs);
    if (this.stopped) return "idle"; // stop() was called during the pause

    // Look again: things may have changed during the pause.
    if (inQuietHours(repo.now(), config.TZ, timing.quietHours)) return "quiet";
    if (guard?.pausedReason()) return "paused";
    const msg = repo.nextUnsent(MAX_SEND_ATTEMPTS, this.coldAllowedNow());
    if (!msg) return "waiting";
    if (!wa.isConnected()) return "offline";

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

    try {
      await wa.sendText(msg.toJid, msg.body);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      guard?.onSendFailed?.(error);
      repo.markFailed(msg.id, error);
      if (msg.applicationId !== null) repo.addEvent(msg.applicationId, "bot", "message_failed", `${msg.kind}: ${error}`);
      logger.warn({ outboxId: msg.id, attempts: msg.attempts + 1, error }, "send failed");
      return "failed";
    }

    repo.markSent(msg.id);
    if (msg.cold) {
      const coldGapMs = pick(timing.coldGapMin, this.deps.random) * 60_000 * multiplier;
      repo.setMeta(NEXT_COLD_KEY, new Date(repo.now().getTime() + coldGapMs).toISOString());
    }
    if (msg.applicationId !== null) {
      const now = repo.now().toISOString();
      if (msg.kind === "intro" || msg.kind === "also_received") repo.updateApplication(msg.applicationId, { introSentAt: now });
      if (msg.kind === "reminder") {
        const app = repo.getApplication(msg.applicationId);
        repo.updateApplication(msg.applicationId, { reminderSentAt: now, reminderCount: (app?.reminderCount ?? 0) + 1 });
      }
      if (CONVERSATION_KINDS.has(msg.kind)) repo.addMessage(msg.applicationId, "out", msg.body);
      repo.addEvent(msg.applicationId, "bot", "message_sent", `${msg.kind} message sent`);
    }
    logger.info({ outboxId: msg.id, kind: msg.kind }, "message sent");
    return "sent";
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
      if (result === "waiting" || result === "quiet" || result === "paused") {
        // Sleep until the next message is due, checking at least once a minute.
        const due = this.nextDueAt();
        const ms = due ? due.getTime() - this.deps.repo.now().getTime() : 60_000;
        await this.sleep(Math.min(60_000, Math.max(1_000, ms)));
      } else if (result === "idle" || result === "offline") await this.sleep(5_000);
      else if (result === "capped") await this.sleep(60_000);
      else if (result === "failed") await this.sleep(30_000);
    }
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }
}

/** When cold messages may go again: the later of the cold gap and the guard's hold. */
export function coldAllowedFrom(repo: Repo, guard?: SendGuard): Date | undefined {
  const next = repo.getMeta(NEXT_COLD_KEY);
  const times = [next ? new Date(next) : undefined, guard?.coldBlockedUntil()].filter((d): d is Date => !!d && !Number.isNaN(d.getTime()));
  return times.length ? times.reduce((a, b) => (b > a ? b : a)) : undefined;
}

/**
 * When the next queued message may go out: its own time, the cold gap and holds,
 * then the quiet hours. Undefined when nothing is waiting or sending is paused.
 * Ignores the short gap between messages and the daily cap. Used by the worker and the Status page.
 */
export function nextDueAt(repo: Repo, timing: Timing, tz: string, guard?: SendGuard): Date | undefined {
  if (guard?.pausedReason()) return undefined;
  const at = (iso: string | undefined) => (iso ? new Date(iso) : undefined);
  return nextSendTime({
    now: repo.now(),
    tz,
    quiet: timing.quietHours,
    warmDue: at(repo.earliestUnsent(MAX_SEND_ATTEMPTS, false)),
    coldDue: at(repo.earliestUnsent(MAX_SEND_ATTEMPTS, true)),
    coldAllowedFrom: coldAllowedFrom(repo, guard),
  });
}
