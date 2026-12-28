// The anti-ban protections, wired to the bot: ban-risk score, automatic pause,
// WhatsApp's reach-out lock (463) and the hold after a reconnect. The logic is in
// src/antiban/ (pure); this file keeps its state in the database (so a restart
// doesn't forget a pause) and sends alerts to the alert URL from Settings.
// Alerts never contain applicant details.
import { HealthMonitor, RISK_LEVELS, type BanRiskLevel, type HealthState, type HealthStatus } from "./antiban/health.ts";
import { RECONNECT_HOLD_MS, ReconnectHold } from "./antiban/reconnect.ts";
import { TimelockGuard, type TimelockState } from "./antiban/timelock.ts";
import type { GroupOpErrorCode } from "./antiban/group-ops.ts";
import type { SendGuard } from "./bot/outbox.ts";
import { MIN_REPLY_RATE, OPENER_PAUSE_MS, openersPerDay, REPLY_SAMPLE, replyRate } from "./antiban/new-contacts.ts";
import { localDate, nextDate, startOfLocalDay } from "./core/time.ts";
import type { Timing } from "./core/timing.ts";
import type { Repo } from "./db/queries.ts";
import type { Logger } from "./logger.ts";

const STATE_KEY = "antiban_state";
/** When a phone was last freshly linked (fewer openers a day for a while). */
export const NEW_LINK_KEY = "new_link_at";
const OPENER_PAUSE_KEY = "openers_paused_until";
const OPENER_PAUSE_SAMPLE_KEY = "openers_paused_for";

export interface OpenerStatus {
  sentToday: number;
  cap: number;
  /** Share of the last 10 openers that got a reply, or undefined until there are 10. */
  replyRate: number | undefined;
  /** Openers paused for too few replies until then (ISO). */
  pausedUntil: string | undefined;
  /** Openers wait until then: the pause, or tomorrow when today's limit is reached. */
  blockedUntil: Date | undefined;
}

interface Saved {
  health?: HealthState;
  timelock?: TimelockState;
  holdUntil?: number | undefined;
  /** Set when sending was paused automatically; only "Resume sending" clears it. */
  paused?: { at: number; risk: BanRiskLevel } | undefined;
  /** After a new link or a logout, sending waits until someone presses "Start sending". */
  gate?: { at: number; reason: GateReason } | undefined;
  /** Sending turned off by hand on the Status page; only turning it back on clears it. */
  manualOff?: { at: number } | undefined;
  lastRisk?: BanRiskLevel;
}

export type GateReason = "new_link" | "logged_out";

export interface ProtectionStatus extends HealthStatus {
  /** Sending waits for "Start sending" since this time (ISO), after a new link or a logout. */
  gate?: { since: string; reason: GateReason } | undefined;
  /** Sending turned off by hand on the Status page since this time (ISO). */
  sendingOffSince?: string | undefined;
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
/** Offline for less than this: a short blip, so the wait after reconnecting is short too. */
export const SHORT_OUTAGE_MS = 2 * 60_000;
/** After a short blip the wait is this share of the usual one (2 to 6 minutes with the default 20 to 60). */
export const SHORT_OUTAGE_HOLD_SHARE = 0.1;

export class Protection implements SendGuard {
  private readonly repo: Repo;
  private readonly logger: Logger;
  private readonly alert: (text: string) => Promise<void> | void;
  private readonly health: HealthMonitor;
  private readonly timelock: TimelockGuard;
  private readonly hold: ReconnectHold;
  private paused: Saved["paused"];
  private gate: Saved["gate"];
  /** Sending turned off by hand on the Status page (since when, ms). */
  private manualOff: Saved["manualOff"];
  private lastRisk: BanRiskLevel;
  private readonly holdMs: () => number;
  /** When the connection last dropped (ms), until it is back. Not saved: a restart gets the full wait anyway. */
  private downSince: number | undefined;

  constructor(deps: { repo: Repo; logger: Logger; alert?: (text: string) => Promise<void> | void; holdMs?: () => number }) {
    this.repo = deps.repo;
    // How long nothing goes out after a connect, a restart or Start sending (a fresh random pick each time).
    this.holdMs = deps.holdMs ?? (() => RECONNECT_HOLD_MS);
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
    this.manualOff = saved.manualOff;
    this.lastRisk = saved.lastRisk ?? "low";
  }

  private save(): void {
    const saved: Saved = {
      health: this.health.getState(),
      timelock: this.timelock.getState(),
      holdUntil: this.hold.getHoldUntil(),
      paused: this.paused,
      gate: this.gate,
      manualOff: this.manualOff,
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

  /**
   * `state` is where the link stood when it dropped. Not counted as warning signs:
   * 515 (WhatsApp asks for a restart, normal right after scanning the QR code) and
   * drops while not linked yet (an unscanned QR code times out).
   */
  onDisconnected(statusCode: number | undefined, state?: string): void {
    this.downSince ??= this.repo.now().getTime();
    const harmless = statusCode === 515 || (state === "waiting_for_link" && statusCode !== 401 && statusCode !== 403);
    if (harmless) return;
    this.health.recordDisconnect(statusCode);
    // Logged out by WhatsApp: when it is linked again, sending waits for "Start sending".
    if (statusCode === 401) this.closeGate("logged_out");
    this.evaluate();
  }

  /**
   * Every time the connection opens: nothing goes out for a while (20 to 60 minutes
   * by default), replies included. After a short blip (offline under 2 minutes) the
   * wait is a tenth of that, so a few seconds offline don't stop everything for an hour.
   */
  onConnected(): void {
    this.health.recordReconnect();
    const now = this.repo.now().getTime();
    const blip = this.downSince !== undefined && now - this.downSince < SHORT_OUTAGE_MS;
    this.downSince = undefined;
    const ms = this.holdMs();
    this.hold.onReconnect(blip ? ms * SHORT_OUTAGE_HOLD_SHARE : ms);
    this.save();
  }

  /** The program just started: nothing goes out for a while. */
  onStart(): void {
    this.hold.onReconnect(this.holdMs());
    this.save();
  }

  /** A phone was freshly linked (QR scan): sending waits for "Start sending", and fewer openers a day for a while. */
  onNewLink(): void {
    this.repo.setMeta(NEW_LINK_KEY, this.repo.now().toISOString());
    this.closeGate("new_link");
  }

  // ── Openers (first messages to strangers) ──

  /**
   * Today's opener count, limit and reply rate. Fewer than 30% of the last 10
   * openers got a reply: openers pause for 24 hours (with an alert).
   */
  openerStatus(timing: Timing, tz: string): OpenerStatus {
    const now = this.repo.now().getTime();
    const newLink = this.repo.getMeta(NEW_LINK_KEY) ?? this.repo.getMeta("warmup_started_at");
    const cap = openersPerDay(now, newLink ? new Date(newLink).getTime() : undefined, timing);
    const dayStart = startOfLocalDay(localDate(new Date(now), tz), tz);
    const sentToday = this.repo.countOpenersSentSince(dayStart.toISOString());
    const rate = replyRate(
      this.repo.sentOpeners().map((o) => ({ sentAt: new Date(o.sentAt).getTime(), repliedAt: o.repliedAt ? new Date(o.repliedAt).getTime() : null })),
      now,
    );
    let pausedUntil = this.repo.getMeta(OPENER_PAUSE_KEY);
    if (pausedUntil && new Date(pausedUntil).getTime() <= now) pausedUntil = undefined;
    const lastPauseRate = this.repo.getMeta(OPENER_PAUSE_SAMPLE_KEY);
    const sample = this.repo.sentOpeners(1)[0]?.sentAt;
    // Pause once per sample: after a pause, wait for a newer opener before judging again.
    if (rate !== undefined && rate < MIN_REPLY_RATE && !pausedUntil && lastPauseRate !== sample) {
      pausedUntil = new Date(now + OPENER_PAUSE_MS).toISOString();
      this.repo.setMeta(OPENER_PAUSE_KEY, pausedUntil);
      if (sample) this.repo.setMeta(OPENER_PAUSE_SAMPLE_KEY, sample);
      this.logger.warn({ rate }, "openers paused: too few replies");
      this.send(
        `Bawwab: openers paused for 24 hours. Only ${Math.round(rate * 100)}% of the last ${REPLY_SAMPLE} people who got an opener replied (at least ${Math.round(MIN_REPLY_RATE * 100)}% is needed). Replies still go out.`,
      );
    }
    const capReached = sentToday >= cap;
    const nextDay = startOfLocalDay(nextDate(localDate(new Date(now), tz)), tz);
    const blocked = [pausedUntil ? new Date(pausedUntil) : undefined, capReached ? nextDay : undefined].filter((d): d is Date => !!d);
    return {
      sentToday,
      cap,
      replyRate: rate,
      pausedUntil,
      blockedUntil: blocked.length ? new Date(Math.max(...blocked.map((d) => d.getTime()))) : undefined,
    };
  }

  /** Openers wait until then (today's limit reached, or paused for too few replies), or undefined. */
  openersBlockedUntil(timing: Timing, tz: string): Date | undefined {
    return this.openerStatus(timing, tz).blockedUntil;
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
   * "Start sending" (user only): opens the gate; nothing goes out for the
   * random wait after a connect (Timing page, 20 to 60 minutes by default). A ban-risk pause from before (the logout itself scores high) is
   * cleared too, if the score is now below 40, so one button is enough.
   */
  startSending(): { stillPaused: boolean; score: number } {
    const score = this.health.getStatus().score;
    if (!this.gate) return { stillPaused: !!this.paused, score };
    this.gate = undefined;
    if (this.paused && score < RESUME_BELOW) this.paused = undefined;
    this.hold.onReconnect(this.holdMs());
    this.save();
    this.logger.info("sending started from the dashboard");
    // A logout scores high, so right after linking again the ban-risk pause may still hold.
    this.send(
      this.paused
        ? `Bawwab: Start sending pressed, but sending stays paused because of the ban risk (score ${score}). Resume it on the Status page once the score is below ${RESUME_BELOW}; it goes down by itself.`
        : `Bawwab: sending started from the dashboard. Nothing goes out for ${this.holdMinutes()} minutes, then messages go out slowly, one by one.`,
    );
    return { stillPaused: !!this.paused, score };
  }

  /** Minutes left of the hold after a connect, restart or Start sending (0 if none). */
  private holdMinutes(): number {
    const until = this.hold.blockedUntil();
    return until === undefined ? 0 : Math.round((until - this.repo.now().getTime()) / 60_000);
  }

  /** Is sending turned off by hand on the Status page? */
  sendingOff(): boolean {
    return !!this.manualOff;
  }

  /**
   * The "Send messages" switch on the Status page (user only). Off: nothing goes to
   * WhatsApp (messages, approvals, rejections); everything waits, nothing is lost.
   * On again: nothing goes out for a while (like after a restart), then slowly, one by one.
   */
  setSending(on: boolean): void {
    if (!on) {
      if (this.manualOff) return;
      this.manualOff = { at: this.repo.now().getTime() };
      this.save();
      this.logger.warn("sending turned off from the dashboard");
      this.send("Bawwab: sending turned off from the dashboard. Messages, approvals and rejections wait until it's turned back on.");
      return;
    }
    if (!this.manualOff) return;
    this.manualOff = undefined;
    this.hold.onReconnect(this.holdMs());
    this.save();
    this.logger.info("sending turned back on from the dashboard");
    this.send(`Bawwab: sending turned back on from the dashboard. Nothing goes out for ${this.holdMinutes()} minutes, then messages go out slowly, one by one.`);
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

  /** A few words for the top bar while sending is paused, or undefined. */
  pauseLabel(): string | undefined {
    if (this.gate) return "Press Start sending";
    if (this.paused) return "Sending paused";
    if (this.manualOff) return "Sending off";
    return undefined;
  }

  pausedReason(): string | undefined {
    if (this.gate) return "Sending paused until you press Start sending.";
    if (this.manualOff) return "Sending is turned off on the Status page.";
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

  /** Every message waits for the hold after a connect, restart, "Start sending" or turning sending back on. */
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
      sendingOffSince: this.manualOff ? this.when(this.manualOff.at) : undefined,
      pausedAt: this.paused ? this.when(this.paused.at) : undefined,
      canResume: s.score < RESUME_BELOW,
      newContactsBlockedUntil: lock ? this.when(lock) : undefined,
      reconnectHoldUntil: hold ? this.when(hold) : undefined,
    };
  }

  /**
   * "Resume sending" (user only): works only when the score is below 40. Like
   * Start sending, nothing goes out for a while first, then slowly, one by one.
   */
  resume(): { ok: true } | { ok: false; error: string } {
    const s = this.health.getStatus();
    if (s.score >= RESUME_BELOW) return { ok: false, error: `The ban risk score is ${s.score}. Sending can be resumed once it is below ${RESUME_BELOW}.` };
    if (!this.paused) return { ok: true };
    this.paused = undefined;
    this.hold.onReconnect(this.holdMs());
    this.save();
    this.logger.info({ score: s.score }, "sending resumed");
    this.send(`Bawwab: sending resumed from the dashboard (ban risk ${s.risk}, score ${s.score}). Nothing goes out for ${this.holdMinutes()} minutes, then messages go out slowly, one by one.`);
    return { ok: true };
  }
}
