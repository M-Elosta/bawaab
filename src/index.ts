// Boot: config, data folder, database, bot, outbox worker, dashboard, daily job.
import { Bot } from "./bot/handlers.ts";
import { OutboxWorker } from "./bot/outbox.ts";
import { BaileysWhatsApp } from "./bot/whatsapp-baileys.ts";
import { ConfigError, formatConfigSummary, parseConfig, type Config } from "./config.ts";
import { openDb } from "./db/connection.ts";
import { Repo } from "./db/queries.ts";
import { createLogger } from "./logger.ts";
import { AUTH_DIR, DB_PATH, ensureDataDirs } from "./paths.ts";
import { DailyScheduler } from "./scheduler/daily.ts";
import { AlertMonitor } from "./alerts.ts";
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
const repo = new Repo(openDb(DB_PATH));
logger.info({ db: DB_PATH, schemaVersion: repo.getMeta("schema_version") }, "database ready");

let bot: Bot | undefined;
let settings: Settings | undefined;
let reconciledAtStartup = false;

const wa = new BaileysWhatsApp({
  authDir: AUTH_DIR,
  logger,
  onStopped: (reason) => logger.error(`WhatsApp stopped: ${reason}`),
  events: {
    onJoinRequest: (event) => bot?.handleJoinRequest(event),
    onParticipantsAdded: (event) => bot?.handleParticipantsAdded(event),
    // A freshly linked number starts its warm-up (low daily cap, rising over 14 days).
    onNewLink: () => settings?.startWarmup(),
    onText: (message) => bot?.handleText(message),
    async onConnected() {
      if (!reconciledAtStartup && bot) {
        reconciledAtStartup = true;
        await bot.reconcile();
      }
    },
  },
});
settings = new Settings(repo, config);
logger.info({ groups: settings.groups.enabled().map((g) => g.jid) }, "enabled groups");
bot = new Bot({ repo, wa, config, settings, logger });

const outbox = new OutboxWorker({ repo, wa, config, settings, logger });
void outbox.run();

// Applicants whose quiet period ended move to review (checked every 15 seconds).
const quietTimer = setInterval(() => {
  bot?.processQuiet().catch((err: unknown) => logger.error({ err }, "quiet-period check failed"));
}, 15_000);

const alerts = new AlertMonitor({ repo, wa, settings, logger });
alerts.start();

const daily = new DailyScheduler({ repo, bot, wa, config, settings, logger });
daily.start();

const server = startServer(createApp({ repo, bot, wa, settings, config, logger }), config.HOST, config.PORT, logger);

await wa.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info(`${signal} received, shutting down`);
    outbox.stop();
    clearInterval(quietTimer);
    daily.stop();
    alerts.stop();
    server.close();
    void wa.stop().finally(() => {
      repo.db.close();
      process.exit(0);
    });
  });
}
