// Limits for WhatsApp group operations (approving and rejecting join requests):
// at most 3 per 10 minutes, and a random 30 to 120 seconds apart. Doing many in
// a burst can trigger "rate-overlimit" or "account_reachout_restricted".
//
// Based on src/groupOperationGuard.ts from baileys-antiban by Kobus Wentzel (MIT
// License, see THIRD_PARTY_NOTICES). Rewritten: the times of recent operations
// are passed in (we keep them in the database), plus the spacing between them.
// No timers, network calls, file reads or environment variables. Pure.

export const GROUP_OP_LIMIT = { max: 3, windowMs: 10 * 60_000 } as const;
export const GROUP_OP_GAP_SEC = { min: 30, max: 120 } as const;

/**
 * When the next group operation may run: undefined if now.
 * `recent`: when earlier operations ran (ms). `nextAllowedAt`: the random spacing after the last one.
 */
export function groupOpWaitUntil(now: number, recent: readonly number[], nextAllowedAt?: number): number | undefined {
  const inWindow = recent.filter((t) => now - t < GROUP_OP_LIMIT.windowMs).sort((a, b) => a - b);
  let until = nextAllowedAt !== undefined && nextAllowedAt > now ? nextAllowedAt : undefined;
  if (inWindow.length >= GROUP_OP_LIMIT.max) {
    // Wait until enough of them leave the 10-minute window.
    const freeAt = inWindow[inWindow.length - GROUP_OP_LIMIT.max]! + GROUP_OP_LIMIT.windowMs;
    until = Math.max(until ?? 0, freeAt);
  }
  return until;
}

export const GROUP_OP_ERRORS = {
  REACHOUT_RESTRICTED: "account_reachout_restricted",
  RATE_OVERLIMIT: "rate-overlimit",
} as const;

export type GroupOpErrorCode = (typeof GROUP_OP_ERRORS)[keyof typeof GROUP_OP_ERRORS];

/** Is this error WhatsApp limiting us? Those are warning signs, not reasons to retry quickly. */
export function classifyGroupOpError(message: string): GroupOpErrorCode | undefined {
  if (message.includes("account_reachout_restricted") || message.includes("reachout")) return GROUP_OP_ERRORS.REACHOUT_RESTRICTED;
  if (message.includes("rate-overlimit") || message.includes("429")) return GROUP_OP_ERRORS.RATE_OVERLIMIT;
  return undefined;
}
