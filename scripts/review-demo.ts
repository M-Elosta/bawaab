// npm run review-demo -- --name "Your Name" --andrew-id yourid --year 2027
//
// Milestone 8 dry run. Starts the dashboard on http://127.0.0.1:8081 with a
// separate demo database (data/demo.db, recreated each time) and a FAKE
// WhatsApp, seeded with five applicants. Nothing touches real WhatsApp, so
// it can run next to the real bot.
//
// The "clean match" must be a real directory entry, so pass a real person
// (for example yourself). The other four are derived from it.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Bot } from "../src/bot/handlers.ts";
import { FakeWhatsApp } from "../src/bot/whatsapp-fake.ts";
import { normalizeAndrewId, normalizeName } from "../src/core/parser.ts";
import { openDb } from "../src/db/connection.ts";
import { Repo } from "../src/db/queries.ts";
import { parseConfig } from "../src/config.ts";
import { Settings } from "../src/settings.ts";
import { Protection } from "../src/protection.ts";
import { createLogger } from "../src/logger.ts";
import { DATA_DIR, ensureDataDirs } from "../src/paths.ts";
import { randomBytes } from "node:crypto";
import { hashPassword } from "../src/web/auth.ts";
import { createApp, startServer } from "../src/web/server.ts";
import { seedDemo } from "./demo-seed.ts";

const { values } = parseArgs({
  options: {
    name: { type: "string" },
    "andrew-id": { type: "string" },
    year: { type: "string" },
    port: { type: "string", default: "8081" },
  },
});

const name = values.name ? normalizeName(values.name) : undefined;
const andrewId = values["andrew-id"] ? normalizeAndrewId(values["andrew-id"]) : undefined;
const year = Number(values.year);
if (!name || !andrewId || !Number.isInteger(year)) {
  console.error('Usage: npm run review-demo -- --name "Your Name" --andrew-id yourid --year 2027');
  console.error("Use a real person who is in the CMU directory (for example yourself): that is the one clean match.");
  process.exit(1);
}

const directory = process.env.DIRECTORY_LOOKUP_URL?.includes("{ANDREW_ID}") ? process.env.DIRECTORY_LOOKUP_URL : undefined;
const tz = "Asia/Qatar";

ensureDataDirs();
const dbPath = join(DATA_DIR, "demo.db");
for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });

const logger = createLogger(process.env.LOG_LEVEL ?? "warn");
const repo = new Repo(openDb(dbPath));
const wa = new FakeWhatsApp();
const seeded = seedDemo(repo, { name, andrewId, year });
wa.pending = seeded.map((s) => ({ jid: s.jid }));
wa.groups = [{ jid: "120363000000000000@g.us", name: "Demo Group", size: 42, botIsAdmin: true, approvalRequired: true }];

// Fresh passwords every run: the demo never reuses your real ones.
const userPassword = randomBytes(9).toString("base64url");
const agentPassword = randomBytes(9).toString("base64url");
const config = parseConfig({
  GROUP_JID: "120363000000000000@g.us",
  GROUP_NAME: "Demo Group",
  ADMIN_PHONE: "97400000000",
  DASHBOARD_URL: "http://127.0.0.1",
  USER_PASSWORD_HASH: hashPassword(userPassword),
  AGENT_PASSWORD_HASH: hashPassword(agentPassword),
  TZ: tz,
  DIRECTORY_LOOKUP_URL: directory,
});
const settings = new Settings(repo, config);
// The anti-ban protections run too (no alerts: the demo has no alert URL), so Status shows them.
const protection = new Protection({ repo, logger });
const bot = new Bot({ repo, wa, config, settings, logger, protection });
const port = Number(values.port);
startServer(createApp({ repo, bot, wa, settings, config, logger, protection }), "127.0.0.1", port, logger);

console.log(`\nReview demo running at http://127.0.0.1:${port}  (fake WhatsApp, demo database ${dbPath})\n`);
console.log("Seeded applicants and the expected outcome:");
for (const s of seeded) console.log(`  #${s.id}  ${s.applicant.expected.toUpperCase().padEnd(7)} ${s.applicant.why}`);
console.log(`\nUser password:     ${userPassword}`);
console.log(`AI agent password: ${agentPassword}`);
console.log("\nSign the AI agent in with the AI agent password, then give it REVIEW.md and this URL.");
console.log("Ctrl+C to stop. Each run starts again from a fresh demo database.\n");
