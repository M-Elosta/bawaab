// Shared test setup: in-memory DB, fake clock, fake WhatsApp, silent logger.
import { Bot } from "../src/bot/handlers.ts";
import { OutboxWorker } from "../src/bot/outbox.ts";
import { FakeWhatsApp } from "../src/bot/whatsapp-fake.ts";
import { parseConfig } from "../src/config.ts";
import { openDb } from "../src/db/connection.ts";
import { Repo } from "../src/db/queries.ts";
import { createLogger } from "../src/logger.ts";
import { Settings } from "../src/settings.ts";
import { hashPassword, hashToken, LoginLimiter } from "../src/web/auth.ts";
import { createApp } from "../src/web/server.ts";
import type { Role } from "../src/core/states.ts";

// Cheap hashes (low scrypt cost) so tests stay fast. Real hashes use the default cost.
export const USER_PASSWORD = "user-password-123";
export const AGENT_PASSWORD = "agent-password-456";
const FAST = { N: 1024, r: 8, p: 1 };
const USER_HASH = hashPassword(USER_PASSWORD, FAST);
const AGENT_HASH = hashPassword(AGENT_PASSWORD, FAST);

export const GROUP = "120363000000000000@g.us";

export function setup(opts: { start?: string; env?: Record<string, string> } = {}) {
  const clock = { now: new Date(opts.start ?? "2026-12-10T09:00:00.000Z") };
  const config = parseConfig({
    GROUP_JID: GROUP,
    GROUP_NAME: "Test Group",
    ADMIN_PHONE: "97499999999",
    DASHBOARD_URL: "https://bawwab.example.ts.net",
    USER_PASSWORD_HASH: USER_HASH,
    AGENT_PASSWORD_HASH: AGENT_HASH,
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
  const limiter = new LoginLimiter(() => clock.now.getTime());
  const app = createApp({ repo, bot, wa, settings, config, logger, limiter, secureCookies: false });
  /** The dashboard, signed in as `role` (or not signed in with null). Same API as app.request. */
  const web = (role: Role | null = "user") => {
    let cookie: string | undefined;
    if (role) {
      const token = `test-token-${role}-${Math.random()}`;
      repo.createSession(hashToken(token), role, new Date(clock.now.getTime() + 86_400_000).toISOString());
      cookie = `bawwab_session=${token}`;
    }
    return {
      request: (path: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        if (cookie) headers.set("cookie", cookie);
        return app.request(path, { ...init, headers });
      },
    };
  };
  return { clock, config, settings, repo, wa, logger, bot, outbox, sleeps, advance, setNow, flush, app, web, limiter };
}

export const HOUR = 3_600_000;
