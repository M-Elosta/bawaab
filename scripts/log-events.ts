// npm run log-events
// Milestone 3 discovery tool: connects and prints every Baileys event, so you
// can see which event a join request produces and which ID it carries
// (a LID like 123...@lid, or a phone JID like 974...@s.whatsapp.net).
// Stop the bot first. Press Ctrl+C to quit.
import { BaileysWhatsApp } from "../src/bot/whatsapp-baileys.ts";
import { createLogger } from "../src/logger.ts";
import { AUTH_DIR, ensureDataDirs } from "../src/paths.ts";

// Never print the login keys, and skip the bulky history sync.
const HIDDEN = new Set(["creds.update", "messaging-history.set"]);
const MAX_CHARS = 3000;

function replacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `<${value.length} bytes>`;
  if (value && typeof value === "object" && (value as { type?: string }).type === "Buffer") return "<bytes>";
  return value;
}

ensureDataDirs();
const wa = new BaileysWhatsApp({
  authDir: AUTH_DIR,
  logger: createLogger(process.env.LOG_LEVEL ?? "warn"),
  onStopped: () => process.exit(1),
  onRawEvent(name, payload) {
    const time = new Date().toISOString();
    if (HIDDEN.has(name)) {
      console.log(`\n[${time}] ${name} (contents hidden)`);
      return;
    }
    let text = JSON.stringify(payload, replacer, 2) ?? String(payload);
    if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS)}\n... (${text.length - MAX_CHARS} more characters)`;
    console.log(`\n[${time}] ${name}\n${text}`);
  },
  events: {
    async onConnected() {
      console.log("\nConnected. Now ask to join the test group from the second phone, then send the bot a DM.");
      console.log("Look for 'group.join-request' and 'messages.upsert' below. Ctrl+C to quit.\n");
    },
  },
});
await wa.start();
