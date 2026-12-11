// Shared test setup: in-memory DB, fake clock, fake WhatsApp, silent logger.
import { Bot } from "../src/bot/handlers.ts";
import { OutboxWorker } from "../src/bot/outbox.ts";
import { FakeWhatsApp } from "../src/bot/whatsapp-fake.ts";
import { parseConfig } from "../src/config.ts";
import { openDb } from "../src/db/connection.ts";
import { Repo } from "../src/db/queries.ts";
import { createLogger } from "../src/logger.ts";
import { Settings } from "../src/settings.ts";

export const GROUP = "120363000000000000@g.us";

export function setup(opts: { start?: string; env?: Record<string, string> } = {}) {
  const clock = { now: new Date(opts.start ?? "2026-12-10T09:00:00.000Z") };
  const config = parseConfig({
    GROUP_JID: GROUP,
    GROUP_NAME: "Test Group",
    ADMIN_PHONE: "97499999999",
    DASHBOARD_URL: "https://bawwab.example.ts.net",
    ...opts.env,
  });
  const repo = new Repo(openDb(":memory:"), () => clock.now);
  const wa = new FakeWhatsApp();
  const logger = createLogger("silent");
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const settings = new Settings(repo, config);
  const bot = new Bot({ repo, wa, config, settings, logger, sleep });
  const outbox = new OutboxWorker({ repo, wa, config, logger, sleep, random: () => 0.5 });
  const advance = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const setNow = (iso: string) => {
    clock.now = new Date(iso);
  };
  /** Send everything queued (each step "waits" the fake delay). */
  const flush = async () => {
    for (let i = 0; i < 100; i++) if ((await outbox.step()) === "idle") break;
  };
  return { clock, config, settings, repo, wa, logger, bot, outbox, sleeps, advance, setNow, flush };
}

export const HOUR = 3_600_000;
