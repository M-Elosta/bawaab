// Boot: config, data folder, WhatsApp connection.
import { BaileysWhatsApp } from "./bot/whatsapp-baileys.ts";
import { ConfigError, formatConfigSummary, parseConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import { AUTH_DIR, ensureDataDirs } from "./paths.ts";

let config;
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

const wa = new BaileysWhatsApp({
  authDir: AUTH_DIR,
  logger,
  onStopped: (reason) => logger.error(`WhatsApp stopped: ${reason}`),
});
await wa.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info(`${signal} received, shutting down`);
    void wa.stop().finally(() => process.exit(0));
  });
}
