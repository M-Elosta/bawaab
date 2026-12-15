// After a reconnect (or a restart): nothing goes out for a while, replies
// included, so the bot doesn't burst-send as soon as it is back (that looks
// automated and can trigger WhatsApp's limits).
//
// Based on the idea of src/reconnectThrottle.ts from
// baileys-antiban by Kobus Wentzel (MIT License, see THIRD_PARTY_NOTICES). Rewritten as a simple hold:
// every message waits 15 minutes. No timers, network calls, file reads or
// environment variables. Pure.

export const RECONNECT_HOLD_MS = 15 * 60_000;

export class ReconnectHold {
  private holdUntil: number | undefined;
  private readonly now: () => number;

  constructor(now: () => number, holdUntil?: number) {
    this.now = now;
    this.holdUntil = holdUntil;
  }

  onReconnect(): void {
    this.holdUntil = Math.max(this.holdUntil ?? 0, this.now() + RECONNECT_HOLD_MS);
  }

  /** Messages wait until this time (ms), or undefined if the hold is over. */
  blockedUntil(): number | undefined {
    return this.holdUntil !== undefined && this.holdUntil > this.now() ? this.holdUntil : undefined;
  }

  /** For saving. */
  getHoldUntil(): number | undefined {
    return this.holdUntil;
  }
}
