// After a reconnect (or a restart): nothing goes out for a while, replies
// included, so the bot doesn't burst-send as soon as it is back (that looks
// automated and can trigger WhatsApp's limits).
//
// Based on the idea of src/reconnectThrottle.ts from
// baileys-antiban by Kobus Wentzel (MIT License, see THIRD_PARTY_NOTICES). Rewritten as a simple hold:
// every message waits until the hold ends. No timers, network calls, file reads or
// environment variables. Pure. The program picks a random hold (20 minutes to an
// hour by default, on the Timing page) and passes it in; 15 minutes if it doesn't.

export const RECONNECT_HOLD_MS = 15 * 60_000;

export class ReconnectHold {
  private holdUntil: number | undefined;
  private readonly now: () => number;

  constructor(now: () => number, holdUntil?: number) {
    this.now = now;
    this.holdUntil = holdUntil;
  }

  onReconnect(holdMs: number = RECONNECT_HOLD_MS): void {
    this.holdUntil = Math.max(this.holdUntil ?? 0, this.now() + Math.max(60_000, holdMs));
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
