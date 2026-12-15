// Reach-out lock (WhatsApp error 463): WhatsApp blocks messages to NEW contacts
// for a while. Messages to people who already wrote to us still work.
//
// Based on src/timelockGuard.ts from baileys-antiban by Kobus Wentzel (MIT
// License, see THIRD_PARTY_NOTICES). Rewritten: no timers (the clock is passed
// in), the state can be saved, and "new contact" means a cold message (see
// src/core/sending.ts). No network calls, file reads or environment variables. Pure.

/** Wait this long after the lock ends before cold messages go again. */
export const RESUME_AFTER_MS = 10 * 60_000;
/** A 463 without an end time from WhatsApp: assume a 60-second lock (as WhatsApp Web does). */
export const ASSUMED_LOCK_MS = 60_000;

export interface TimelockState {
  active: boolean;
  /** When WhatsApp says the lock ends (ms). */
  endsAt?: number | undefined;
  /** When the lock was first seen (ms). */
  detectedAt?: number | undefined;
  /** When it was lifted (ms), if it has been. */
  liftedAt?: number | undefined;
}

export class TimelockGuard {
  private state: TimelockState;
  private readonly now: () => number;

  constructor(now: () => number, state?: TimelockState) {
    this.now = now;
    this.state = state ? { ...state } : { active: false };
  }

  getState(): TimelockState {
    return { ...this.state };
  }

  /**
   * WhatsApp's own notice (Baileys connection.update reachoutTimeLock).
   * Returns "locked" when a new lock starts, "lifted" when one ends, else undefined.
   */
  onTimelockUpdate(update: { isActive?: boolean | undefined; endsAt?: number | undefined }): "locked" | "lifted" | undefined {
    const was = this.isLocked();
    if (update.isActive) {
      this.state = {
        active: true,
        endsAt: update.endsAt ?? this.now() + ASSUMED_LOCK_MS,
        detectedAt: was ? this.state.detectedAt : this.now(),
      };
      return was ? undefined : "locked";
    }
    if (this.state.active) {
      this.state = { ...this.state, active: false, liftedAt: this.now() };
      return "lifted";
    }
    return undefined;
  }

  /** A 463 error from a failed send, before WhatsApp's notice says how long: assume 60 seconds. */
  record463(): "locked" | undefined {
    if (this.isLocked()) return undefined;
    return this.onTimelockUpdate({ isActive: true, endsAt: this.now() + ASSUMED_LOCK_MS }) === "locked" ? "locked" : undefined;
  }

  /** Is the lock itself still on (ignoring the 10 minutes after)? */
  isLocked(): boolean {
    return this.state.active && (this.state.endsAt === undefined || this.state.endsAt > this.now());
  }

  /**
   * Cold messages wait until this time (10 minutes after the lock ends or is
   * lifted), or undefined if they may go now.
   */
  coldBlockedUntil(): number | undefined {
    const end = this.state.active ? this.state.endsAt : Math.min(this.state.endsAt ?? Infinity, this.state.liftedAt ?? Infinity);
    if (end === undefined || !Number.isFinite(end)) return undefined;
    const until = end + RESUME_AFTER_MS;
    return until > this.now() ? until : undefined;
  }
}
