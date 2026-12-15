// The anti-ban protections, wired to the bot: ban-risk score, automatic pause,
// WhatsApp's reach-out lock (463) and the hold after a reconnect. The logic is in
// src/antiban/ (pure); this file keeps its state in the database (so a restart
// doesn't forget a pause) and sends alerts to the alert URL from Settings.
// Alerts never contain applicant details.
import { HealthMonitor, RISK_LEVELS, type BanRiskLevel, type HealthState, type HealthStatus } from "./antiban/health.ts";
import { ReconnectHold } from "./antiban/reconnect.ts";
import { TimelockGuard, type TimelockState } from "./antiban/timelock.ts";
import type { GroupOpErrorCode } from "./antiban/group-ops.ts";
import type { SendGuard } from "./bot/outbox.ts";
import type { Repo } from "./db/queries.ts";
import type { Logger } from "./logger.ts";

const STATE_KEY = "antiban_state";

interface Saved {
  health?: HealthState;
  timelock?: TimelockState;
  holdUntil?: number | undefined;
  /** Set when sending was paused automatically; only "Resume sending" clears it. */
  paused?: { at: number; risk: BanRiskLevel } | undefined;
  lastRisk?: BanRiskLevel;
}

export interface ProtectionStatus extends HealthStatus {
  /** When sending was paused (ISO), if it is. */
  pausedAt?: string | undefined;
  /** Resume works only below this score. */
  canResume: boolean;
  /** WhatsApp blocks new contacts until this time (ISO), cold messages wait until 10 minutes after. */
  newContactsBlockedUntil?: string | undefined;
  /** Cold messages wait until this time after a reconnect (ISO). */
  reconnectHoldUntil?: string | undefined;
}

export const RESUME_BELOW = 40;

export class Protection implements SendGuard {
  private readonly repo: Repo;
  private readonly logger: Logger;
  private readonly alert: (text: string) => Promise<void> | void;
  private readonly health: HealthMonitor;
  private readonly timelock: TimelockGuard;
  private readonly hold: ReconnectHold;
  private paused: Saved["paused"];
  private lastRisk: BanRiskLevel;

  constructor(deps: { repo: Repo; logger: Logger; alert?: (text: string) => Promise<void> | void }) {
    this.repo = deps.repo;
    this.logger = deps.logger;
    this.alert = deps.alert ?? (() => undefined);
    let saved: Saved = {};
    try {
      saved = JSON.parse(this.repo.getMeta(STATE_KEY) ?? "{}") as Saved;
    } catch {
      saved = {};
    }
    const now = () => this.repo.now().getTime();
    this.health = new HealthMonitor(now, saved.health);
    this.timelock = new TimelockGuard(now, saved.timelock);
    this.hold = new ReconnectHold(now, saved.holdUntil);
    this.paused = saved.paused;
    this.lastRisk = saved.lastRisk ?? "low";
  }

  private save(): void {
    const saved: Saved = {
      health: this.health.getState(),
      timelock: this.timelock.getState(),
      holdUntil: this.hold.getHoldUntil(),
      paused: this.paused,
      lastRisk: this.lastRisk,
    };
    this.repo.setMeta(STATE_KEY, JSON.stringify(saved));
  }

  private send(text: string): void {
    try {
      void Promise.resolve(this.alert(text)).catch((err: unknown) =>
        this.logger.warn({ err: err instanceof Error ? err.message : String(err) }, "could not send anti-ban alert"),
      );
    } catch (err) {
      this.logger.warn({ err }, "could not send anti-ban alert");
    }
  }

  private when(ms: number): string {
    return new Date(ms).toISOString();
  }

  /**
   * Look at the score: alert when the level changes; at high or critical, pause
   * all sending (and group operations) and alert. Called after every event and
   * once a minute (the score decays with time).
   */
  evaluate(): HealthStatus {
    const status = this.health.getStatus();
    if (status.risk !== this.lastRisk) {
      this.logger.warn({ from: this.lastRisk, to: status.risk, score: status.score }, "ban risk level changed");
      this.send(`Bawwab: ban risk is now ${status.risk} (score ${status.score}). ${status.reasons.join("; ")}.`);
      this.lastRisk = status.risk;
    }
    const level = RISK_LEVELS.indexOf(status.risk);
    // Already paused at high, now critical: say so (stop for a day or two).
    const worse = this.paused && status.risk === "critical" && this.paused.risk !== "critical";
    if (level >= RISK_LEVELS.indexOf("high") && (!this.paused || worse)) {
      this.paused = { at: this.repo.now().getTime(), risk: status.risk };
      this.logger.error({ score: status.score, reasons: status.reasons }, "sending paused automatically");
      this.send(
        status.risk === "critical"
          ? `Bawwab: sending PAUSED, ban risk critical (score ${status.score}). Stop for 24 to 48 hours before reconnecting. ${status.reasons.join("; ")}.`
          : `Bawwab: sending paused, ban risk high (score ${status.score}). Messages wait in the outbox. Resume on the Status page once the score is below ${RESUME_BELOW}. ${status.reasons.join("; ")}.`,
      );
    }
    this.save();
    return status;
  }

  // ── Events from WhatsApp and the outbox ──

  onDisconnected(statusCode: number | undefined): void {
    this.health.recordDisconnect(statusCode);
    this.evaluate();
  }

  /** Every time the connection opens: cold messages wait 15 minutes. */
  onConnected(): void {
    this.health.recordReconnect();
    this.hold.onReconnect();
    this.save();
  }

  onSendFailed(error: string): void {
    this.health.recordMessageFailed(error);
    this.evaluate();
  }

  onReachoutLock(update: { active: boolean; endsAt?: Date | undefined }): void {
    const change = this.timelock.onTimelockUpdate({ isActive: update.active, endsAt: update.endsAt?.getTime() });
    if (change === "locked") {
      this.health.recordReachoutTimelock(update.endsAt ? `until ${this.when(update.endsAt.getTime())}` : undefined);
      const until = this.timelock.coldBlockedUntil();
      this.send(`Bawwab: WhatsApp blocked messages to new contacts (reach-out lock, 463). Intros and reminders wait until ${until ? this.when(until) : "it lifts"}; replies to people who wrote still go out.`);
    } else if (change === "lifted") {
      const until = this.timelock.coldBlockedUntil();
      this.send(`Bawwab: the reach-out lock was lifted. Intros and reminders resume${until ? ` at ${this.when(until)}` : ""}.`);
    } else if (update.active) {
      this.health.recordReachoutTimelock();
    }
    this.evaluate();
  }

  /** WhatsApp limited an approve or reject: a warning sign, not a reason to retry quickly. */
  onGroupOpError(code: GroupOpErrorCode): void {
    if (code === "account_reachout_restricted") {
      this.health.recordReachoutTimelock("group operation: account_reachout_restricted");
      if (this.timelock.record463() === "locked") {
        this.send("Bawwab: WhatsApp restricted reaching out (account_reachout_restricted). Intros and reminders wait; replies still go out.");
      }
    } else {
      this.health.recordRateLimited("group operation: rate-overlimit");
    }
    this.evaluate();
  }

  // ── What the outbox and the group-operation queue ask ──

  pausedReason(): string | undefined {
    if (!this.paused) return undefined;
    return `Sending was paused at ${this.when(this.paused.at)} because the ban risk was ${this.paused.risk}.`;
  }

  /** Medium risk: every gap is doubled. */
  gapMultiplier(): number {
    return this.health.getStatus().risk === "medium" ? 2 : 1;
  }

  coldBlockedUntil(): Date | undefined {
    const times = [this.timelock.coldBlockedUntil(), this.hold.coldBlockedUntil()].filter((t): t is number => t !== undefined);
    return times.length ? new Date(Math.max(...times)) : undefined;
  }

  status(): ProtectionStatus {
    const s = this.health.getStatus();
    const lock = this.timelock.coldBlockedUntil();
    const hold = this.hold.coldBlockedUntil();
    return {
      ...s,
      pausedAt: this.paused ? this.when(this.paused.at) : undefined,
      canResume: s.score < RESUME_BELOW,
      newContactsBlockedUntil: lock ? this.when(lock) : undefined,
      reconnectHoldUntil: hold ? this.when(hold) : undefined,
    };
  }

  /** "Resume sending" (user only): works only when the score is below 40. */
  resume(): { ok: true } | { ok: false; error: string } {
    const s = this.health.getStatus();
    if (s.score >= RESUME_BELOW) return { ok: false, error: `The ban risk score is ${s.score}. Sending can be resumed once it is below ${RESUME_BELOW}.` };
    if (!this.paused) return { ok: true };
    this.paused = undefined;
    this.save();
    this.logger.info({ score: s.score }, "sending resumed");
    this.send(`Bawwab: sending resumed from the dashboard (ban risk ${s.risk}, score ${s.score}).`);
    return { ok: true };
  }
}
