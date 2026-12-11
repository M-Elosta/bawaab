// Sends queued messages one at a time, with a random gap since the previous
// message (a fresh value each time), and at most the daily cap per day (local day).
// Messages are stored in the outbox table first, so a restart loses nothing,
// and sent_at is set right after a successful send, so nothing is sent twice.
import type { Config } from "../config.ts";
import { pick, type Timing } from "../core/timing.ts";
import { localDate, startOfLocalDay } from "../core/time.ts";
import type { Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import type { WhatsApp } from "./whatsapp.ts";

export const MAX_SEND_ATTEMPTS = 5;

export type OutboxStep = "sent" | "idle" | "capped" | "offline" | "failed" | "skipped";

/** Random whole number of milliseconds between min and max seconds. Pure. */
export function pickDelayMs(minSec: number, maxSec: number, random: () => number = Math.random): number {
  return Math.round((minSec + (maxSec - minSec) * random()) * 1000);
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

  /** Do one step: wait the random delay, then send the oldest queued message (if allowed). */
  async step(): Promise<OutboxStep> {
    const { repo, wa, config, settings, logger } = this.deps;
    if (!repo.nextUnsent(MAX_SEND_ATTEMPTS)) return "idle";
    const cap = settings.dailyCap?.() ?? settings.timing().maxPerDay;
    if (this.sentToday() >= cap) {
      repo.setMeta("cap_hit_on", localDate(repo.now(), config.TZ));
      return "capped";
    }
    if (!wa.isConnected()) return "offline";

    // Keep a random gap since the last message we sent.
    const gapMs = pick(settings.timing().gapSec, this.deps.random) * 1000;
    const last = repo.lastSentAt();
    const waitMs = last ? Math.max(0, gapMs - (repo.now().getTime() - new Date(last).getTime())) : 0;
    if (waitMs > 0) await this.sleep(waitMs);
    if (this.stopped) return "idle"; // stop() was called during the pause

    // Look again: things may have changed during the pause.
    const msg = repo.nextUnsent(MAX_SEND_ATTEMPTS);
    if (!msg) return "idle";
    if (!wa.isConnected()) return "offline";

    if (msg.applicationId !== null && NEEDS_WAITING_REPLY.has(msg.kind)) {
      const app = repo.getApplication(msg.applicationId);
      if (!app || app.state !== "WAITING_REPLY") {
        repo.deleteOutbox(msg.id);
        repo.addEvent(msg.applicationId, "bot", "message_dropped", `Did not send the ${msg.kind} message: application is ${app?.state ?? "gone"}`);
        return "skipped";
      }
    }

    try {
      await wa.sendText(msg.toJid, msg.body);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      repo.markFailed(msg.id, error);
      if (msg.applicationId !== null) repo.addEvent(msg.applicationId, "bot", "message_failed", `${msg.kind}: ${error}`);
      logger.warn({ outboxId: msg.id, attempts: msg.attempts + 1, error }, "send failed");
      return "failed";
    }

    repo.markSent(msg.id);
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
      if (result === "idle" || result === "offline") await this.sleep(5_000);
      else if (result === "capped") await this.sleep(60_000);
      else if (result === "failed") await this.sleep(30_000);
    }
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }
}
