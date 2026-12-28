// Boot: config, data folder, database, bot, outbox worker, dashboard, daily job.
import { CatchUp } from "./bot/catch-up.ts";
import { Bot } from "./bot/handlers.ts";
import { ChatLabeler } from "./bot/labels.ts";
import { OutboxWorker } from "./bot/outbox.ts";
import { BaileysWhatsApp } from "./bot/whatsapp-baileys.ts";
import { ConfigError, formatConfigSummary, parseConfig, retiredKeysIn, type Config } from "./config.ts";
import { openDb } from "./db/connection.ts";
import { Repo } from "./db/queries.ts";
import { createLogger } from "./logger.ts";
import { AUTH_DIR, DB_PATH, ensureDataDirs } from "./paths.ts";
import { DailyScheduler } from "./scheduler/daily.ts";
import { AlertMonitor, postAlert } from "./alerts.ts";
import { Protection } from "./protection.ts";
import { pick } from "./core/timing.ts";
import { Settings } from "./settings.ts";
import { createApp, startServer } from "./web/server.ts";

let config: Config;
try {
  config = parseConfig(process.env);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}
console.log(formatConfigSummary(config));

ensureDataDirs();
const logger = createLogger();
// A promise that fails with nobody waiting for it (for example inside a Baileys event)
// is logged instead of ending the program in the middle of a send.
process.on("unhandledRejection", (err) => logger.error({ err }, "unhandled promise rejection"));
const repo = new Repo(openDb(DB_PATH));
logger.info({ db: DB_PATH, schemaVersion: repo.getMeta("schema_version") }, "database ready");
// The dashboard has no passwords any more: say so if .env still has them.
const retired = retiredKeysIn(process.env);
if (retired.length) logger.info({ keys: retired }, "these .env lines are no longer used (the dashboard has no sign-in): you can delete them");

let bot: Bot | undefined;
let settings: Settings | undefined;
let protection: Protection | undefined;
let labeler: ChatLabeler | undefined;
// After every connect (not only the first): pick up join requests missed while disconnected.
const catchUp = new CatchUp(
  async () => bot?.reconcile(),
  (err) => logger.error({ err }, "catching up after a connect failed"),
);

const wa = new BaileysWhatsApp({
  authDir: AUTH_DIR,
  logger,
  onStopped: (reason) => logger.error(`WhatsApp stopped: ${reason}`),
  events: {
    onJoinRequest: (event) => bot?.handleJoinRequest(event),
    onParticipantsAdded: (event) => bot?.handleParticipantsAdded(event),
    // A freshly linked number starts its warm-up (low daily cap, rising over 14 days),
    // and sending waits until someone presses "Start sending".
    onNewLink: () => {
      settings?.startWarmup();
      protection?.onNewLink();
    },
    onText: (message) => bot?.handleText(message),
    // Anti-ban: warning signs for the ban-risk score, and WhatsApp's reach-out lock (463).
    // Where the link stood when it dropped: an unscanned QR code timing out is no warning sign.
    onDisconnected: (statusCode) => protection?.onDisconnected(statusCode, wa.linkStatus().state),
    onReachoutLock: (update) => protection?.onReachoutLock(update),
    // WhatsApp Business chat labels created, renamed or deleted (on the phone too).
    onLabelEdit: (edit) => labeler?.onLabelEdit(edit),
    async onConnected() {
      // After every (re)connect, nothing goes out for the random wait on the Timing page.
      protection?.onConnected();
      await catchUp.onConnected();
    },
  },
});
settings = new Settings(repo, config);
logger.info({ groups: settings.groups.enabled().map((g) => g.jid) }, "enabled groups");
const alertSettings = settings;
protection = new Protection({
  repo,
  logger,
  alert: async (text) => {
    const url = alertSettings.alertUrl();
    if (url) await postAlert(url, text);
  },
  // How long nothing goes out after linking, reconnecting, restarting or Start sending:
  // a fresh random wait from the Timing page each time.
  holdMs: () => pick(settings.timing().afterConnectMin) * 60_000,
});
bot = new Bot({ repo, wa, config, settings, logger, protection });
labeler = new ChatLabeler({ repo, wa, logger, protection });

const outbox = new OutboxWorker({ repo, wa, config, settings, logger, guard: protection });
void outbox.run();

// Applicants whose quiet period ended move to review (checked every 15 seconds).
const quietTimer = setInterval(() => {
  bot?.processQuiet().catch((err: unknown) => logger.error({ err }, "quiet-period check failed"));
}, 15_000);

// Approvals and rejections waiting for WhatsApp's limits (checked every 15 seconds).
const groupOpsTimer = setInterval(() => {
  bot?.processGroupOps().catch((err: unknown) => logger.error({ err }, "group operation failed"));
}, 15_000);

// WhatsApp Business labels on applicants' chats (Waiting, Accepted, Rejected, Blacklisted):
// one chat at a time, every 15 seconds, apart from approvals and rejections.
const labelTimer = setInterval(() => {
  labeler?.process().catch((err: unknown) => logger.error({ err }, "chat label update failed"));
}, 15_000);

// The ban-risk score goes down with time: look at it once a minute (alerts when the level changes).
const protectionTimer = setInterval(() => protection?.evaluate(), 60_000);

const alerts = new AlertMonitor({ repo, wa, settings, logger });
alerts.start();

const daily = new DailyScheduler({ repo, bot, wa, config, settings, logger });
daily.start();

const server = startServer(createApp({ repo, bot, wa, settings, config, logger, protection }), config.HOST, config.PORT, logger);

// Before connecting: nothing goes out for the random wait after a connect, and intros or reminders still
// queued from before are cancelled (they would go to people who haven't written).
protection.onStart();
bot.cancelQueuedColdOnStart();

// Before connecting, so a stop during the first connect still shuts down cleanly.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info(`${signal} received, shutting down`);
    outbox.stop();
    clearInterval(quietTimer);
    clearInterval(groupOpsTimer);
    clearInterval(labelTimer);
    clearInterval(protectionTimer);
    daily.stop();
    alerts.stop();
    server.close();
    void wa.stop().finally(() => {
      repo.db.close();
      process.exit(0);
    });
  });
}

await wa.start();
