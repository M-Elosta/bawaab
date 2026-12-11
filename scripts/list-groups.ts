// npm run list-groups
// Connects with the saved WhatsApp login (shows a QR code the first time),
// prints every group the bot's number is in, then exits.
// Stop the bot first: two programs using the same login kick each other out.
import { BaileysWhatsApp } from "../src/bot/whatsapp-baileys.ts";
import { createLogger } from "../src/logger.ts";
import { AUTH_DIR, ensureDataDirs } from "../src/paths.ts";

// Group names are typed by people: drop control characters before printing to a terminal.
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

ensureDataDirs();
const logger = createLogger(process.env.LOG_LEVEL ?? "warn");

const wa: BaileysWhatsApp = new BaileysWhatsApp({
  authDir: AUTH_DIR,
  logger,
  onStopped: () => process.exit(1),
  events: {
    async onConnected() {
      const groups = await wa.listGroups();
      groups.sort((a, b) => a.name.localeCompare(b.name));
      console.log(`\n${groups.length} group(s):\n`);
      for (const g of groups) {
        console.log(`${clean(g.name)}`);
        console.log(`  GROUP_JID=${g.jid}`);
        console.log(`  members: ${g.size}   bot is admin: ${g.botIsAdmin ? "yes" : "NO"}   approve new participants: ${g.approvalRequired ? "on" : "OFF"}\n`);
      }
      console.log("Copy the GROUP_JID line of your group into .env.");
      console.log("The bot must be admin and 'Approve new participants' must be on.");
      await wa.stop();
      // Give Baileys a moment to save the login before exiting.
      setTimeout(() => process.exit(0), 1_000);
    },
  },
});

await wa.start();
