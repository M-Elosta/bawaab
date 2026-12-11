// What to do when the WhatsApp connection closes. Pure: no I/O.
// Status codes come from Baileys' DisconnectReason.

export type ReconnectDecision =
  | { action: "reconnect"; delayMs: number }
  | { action: "stop"; reason: string };

const LOGGED_OUT = 401;
const FORBIDDEN = 403;
const MULTIDEVICE_MISMATCH = 411;
const CONNECTION_REPLACED = 440;
const RESTART_REQUIRED = 515;

const BASE_DELAY_MS = 2_000;
const MAX_DELAY_MS = 5 * 60_000;

/**
 * attempt = how many reconnects in a row have failed so far (0 for the first).
 * Delay doubles each time: 2s, 4s, 8s ... capped at 5 minutes.
 */
export function decideReconnect(statusCode: number | undefined, attempt: number): ReconnectDecision {
  switch (statusCode) {
    case LOGGED_OUT:
      return {
        action: "stop",
        reason:
          "WhatsApp logged this device out. Delete the data/auth folder and start again to scan a new QR code.",
      };
    case CONNECTION_REPLACED:
      return {
        action: "stop",
        reason:
          "Another program connected with the same WhatsApp login and replaced this one (for example list-groups while the bot was running). Restart the bot.",
      };
    case FORBIDDEN:
      return { action: "stop", reason: "WhatsApp refused the connection (403). The number may be banned or restricted." };
    case MULTIDEVICE_MISMATCH:
      return { action: "stop", reason: "WhatsApp reported a multi-device mismatch (411). Delete data/auth and scan again." };
    case RESTART_REQUIRED:
      // Normal right after scanning the QR code.
      return { action: "reconnect", delayMs: 0 };
    default:
      return { action: "reconnect", delayMs: Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS) };
  }
}
