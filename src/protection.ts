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
  /** After a new link or a logout, sending waits until someone presses "Start sending". */
  gate?: { at: number; reason: GateReason } | undefined;
  lastRisk?: BanRiskLevel;
}

export type GateReason = "new_link" | "logged_out";

export interface ProtectionStatus extends HealthStatus {
  /** Sending waits for "Start sending" since this time (ISO), after a new link or a logout. */
  gate?: { since: string; reason: GateReason } | undefined;
  /** When sending was paused (ISO), if it is. */
  pausedAt?: string | undefined;
  /** Resume works only below this score. */
  canResume: boolean;
  /** WhatsApp blocks new contacts until this time (ISO), cold messages wait until 10 minutes after. */
  newContactsBlockedUntil?: string | undefined;
  /** Nothing goes out until this time, after a connect or restart (ISO). */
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
  private gate: Saved["gate"];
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
    this.gate = saved.gate;
    this.lastRisk = saved.lastRisk ?? "low";
  }

  private save(): void {
    const saved: Saved = {
      health: this.health.getState(),
      timelock: this.timelock.getState(),
      holdUntil: this.hold.getHoldUntil(),
      paused: this.paused,
      gate: this.gate,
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
    // Logged out by WhatsApp: when it is linked again, sending waits for "Start sending".
    if (statusCode === 401) this.closeGate("logged_out");
    this.evaluate();
  }

  /** Every time the connection opens: nothing goes out for 15 minutes, replies included. */
  onConnected(): void {
    this.health.recordReconnect();
    this.hold.onReconnect();
    this.save();
  }

  /** The program just started: nothing goes out for 15 minutes. */
  onStart(): void {
    this.hold.onReconnect();
    this.save();
  }

  /** A phone was freshly linked (QR scan): sending waits for "Start sending". */
  onNewLink(): void {
    this.closeGate("new_link");
  }

  private closeGate(reason: GateReason): void {
    if (this.gate) return;
    this.gate = { at: this.repo.now().getTime(), reason };
    this.logger.warn({ reason }, "sending waits for Start sending");
    this.send(
      reason === "new_link"
        ? "Bawwab: a phone was linked. Sending is paused until you press Start sending on the Status page."
        : "Bawwab: WhatsApp logged the bot out. After linking again, sending stays paused until you press Start sending on the Status page.",
    );
    this.save();
  }

  /**
   * "Start sending" (user only): opens the gate; nothing goes out for 15 more
   * minutes. A ban-risk pause from before (the logout itself scores high) is
   * cleared too, if the score is now below 40, so one button is enough.
   */
  startSending(): void {
    if (!this.gate) return;
    this.gate = undefined;
    if (this.paused && this.health.getStatus().score < RESUME_BELOW) this.paused = undefined;
    this.hold.onReconnect();
    this.save();
    this.logger.info("sending started from the dashboard");
    this.send("Bawwab: sending started from the dashboard. Nothing goes out for 15 minutes, then messages go out slowly, one by one.");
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
    if (this.gate) return "Sending paused until you press Start sending.";
    if (!this.paused) return undefined;
    return `Sending was paused at ${this.when(this.paused.at)} because the ban risk was ${this.paused.risk}.`;
  }

  /** Medium risk: every gap is doubled. */
  gapMultiplier(): number {
    return this.health.getStatus().risk === "medium" ? 2 : 1;
  }

  /** Cold messages wait for the reach-out lock (plus 10 minutes). */
  coldBlockedUntil(): Date | undefined {
    const t = this.timelock.coldBlockedUntil();
    return t === undefined ? undefined : new Date(t);
  }

  /** Every message waits for the 15 minutes after a connect, restart or "Start sending". */
  allBlockedUntil(): Date | undefined {
    const t = this.hold.blockedUntil();
    return t === undefined ? undefined : new Date(t);
  }

  status(): ProtectionStatus {
    const s = this.health.getStatus();
    const lock = this.timelock.coldBlockedUntil();
    const hold = this.hold.blockedUntil();
    return {
      ...s,
      gate: this.gate ? { since: this.when(this.gate.at), reason: this.gate.reason } : undefined,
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
