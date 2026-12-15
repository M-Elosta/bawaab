// Health monitor: spots WhatsApp ban warning signs early and scores the risk.
//
// Based on src/health.ts from baileys-antiban by Kobus Wentzel (MIT License,
// see THIRD_PARTY_NOTICES). Rewritten: the clock is passed in, the state can
// be saved and loaded, WhatsApp limiting approvals and rejections counts too,
// and there are no timers, network calls, file reads or environment variables.
// Pure: no I/O.

export type BanRiskLevel = "low" | "medium" | "high" | "critical";

export const RISK_LEVELS: readonly BanRiskLevel[] = ["low", "medium", "high", "critical"];

export type HealthEventType = "disconnect" | "forbidden" | "loggedOut" | "messageFailed" | "reachoutTimelocked" | "rateLimited" | "reconnect";

export interface HealthEvent {
  type: HealthEventType;
  /** Milliseconds since 1970. */
  at: number;
  detail?: string | undefined;
}

/** Everything the monitor remembers, so it can be saved and loaded again. */
export interface HealthState {
  events: HealthEvent[];
  /** When the last bad event happened (ms), for the decay. */
  lastBadAt: number;
  /** Was the last bad event a 401 or 403 (slower decay)? */
  lastWasSevere: boolean;
}

export interface HealthStatus {
  risk: BanRiskLevel;
  /** 0 to 100; higher is more danger. */
  score: number;
  reasons: string[];
  recommendation: string;
}

const HOUR = 3_600_000;
const KEEP = 6 * HOUR;

/** Disconnects in the last hour before they count (+30). */
const DISCONNECT_THRESHOLD = 3;
/** Failed sends in the last hour before they count (+20). */
const FAILED_THRESHOLD = 5;

export function emptyHealthState(now: number): HealthState {
  return { events: [], lastBadAt: now, lastWasSevere: false };
}

/** Score to level: low under 15, medium 15 to 39, high 40 to 79, critical 80 and up. */
export function riskLevel(score: number): BanRiskLevel {
  if (score >= 80) return "critical";
  if (score >= 40) return "high";
  if (score >= 15) return "medium";
  return "low";
}

export class HealthMonitor {
  private state: HealthState;
  private readonly now: () => number;

  constructor(now: () => number, state?: HealthState) {
    this.now = now;
    this.state = state ? { ...state, events: [...state.events] } : emptyHealthState(now());
  }

  /** A copy of the state, to save. */
  getState(): HealthState {
    return { ...this.state, events: [...this.state.events] };
  }

  /** The connection closed. 401 = logged out, 403 = forbidden, anything else a disconnect. */
  recordDisconnect(reason: string | number | undefined): void {
    const r = String(reason ?? "");
    if (r === "403" || r === "forbidden") this.bad("forbidden", true, r);
    else if (r === "401" || r === "loggedOut") this.bad("loggedOut", true, r);
    else this.bad("disconnect", false, r || undefined);
  }

  recordReconnect(): void {
    this.state.events.push({ type: "reconnect", at: this.now() });
  }

  recordMessageFailed(error?: string): void {
    this.bad("messageFailed", false, error);
  }

  /** A 463 reach-out lock: WhatsApp blocks messages to new contacts. */
  recordReachoutTimelock(detail?: string): void {
    this.bad("reachoutTimelocked", false, detail);
  }

  /** WhatsApp said "rate-overlimit" to an approve or reject: scored like a reach-out lock. */
  recordRateLimited(detail?: string): void {
    this.bad("rateLimited", false, detail);
  }

  private bad(type: HealthEventType, severe: boolean, detail?: string): void {
    const at = this.now();
    this.state.events.push({ type, at, ...(detail ? { detail } : {}) });
    this.state.lastBadAt = at;
    this.state.lastWasSevere = severe;
  }

  getStatus(): HealthStatus {
    const now = this.now();
    this.state.events = this.state.events.filter((e) => now - e.at < KEEP);
    const hour = this.state.events.filter((e) => now - e.at < HOUR);
    const count = (type: HealthEventType) => hour.filter((e) => e.type === type).length;
    const forbidden = count("forbidden");
    const loggedOut = count("loggedOut");
    const timelocked = count("reachoutTimelocked");
    const disconnects = count("disconnect");
    const failed = count("messageFailed");
    const rateLimited = count("rateLimited");

    let score = 0;
    const reasons: string[] = [];
    if (forbidden > 0) {
      score += 40 * forbidden;
      reasons.push(`${forbidden} "forbidden" (403) error${forbidden > 1 ? "s" : ""} in the last hour`);
    }
    if (loggedOut > 0) {
      score += 60;
      reasons.push("Logged out by WhatsApp (401): possibly a temporary ban");
    }
    if (timelocked > 0) {
      score += 25;
      reasons.push(`${timelocked} reach-out lock (463) error${timelocked > 1 ? "s" : ""} in the last hour: WhatsApp blocked messages to new contacts`);
    }
    if (rateLimited > 0) {
      score += 25;
      reasons.push(`WhatsApp limited approvals and rejections (rate-overlimit) ${rateLimited} time${rateLimited > 1 ? "s" : ""} in the last hour`);
    }
    if (disconnects >= DISCONNECT_THRESHOLD) {
      score += 30;
      reasons.push(`${disconnects} disconnects in the last hour`);
    }
    if (failed >= FAILED_THRESHOLD) {
      score += 20;
      reasons.push(`${failed} failed sends in the last hour`);
    }
    score = Math.min(100, score);

    // The score decays with time since the last bad event: 2 points a minute after
    // a 401 or 403 (about 50 minutes to clear 100), 5 a minute otherwise.
    const minutes = (now - this.state.lastBadAt) / 60_000;
    const rate = this.state.lastWasSevere ? 2 : 5;
    score = Math.max(0, score - Math.floor(minutes * rate));

    const risk = riskLevel(score);
    const recommendation =
      risk === "critical"
        ? "Stop for 24 to 48 hours before reconnecting."
        : risk === "high"
          ? "Sending is paused. Wait an hour or two before resuming."
          : risk === "medium"
            ? "Every gap between messages is doubled."
            : "Operating normally.";
    return { risk, score, reasons: reasons.length ? reasons : ["No warning signs"], recommendation };
  }
}
