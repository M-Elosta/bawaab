// Shared test setup: in-memory DB, fake clock, fake WhatsApp, silent logger.
import { Bot } from "../src/bot/handlers.ts";
import { OutboxWorker } from "../src/bot/outbox.ts";
import { FakeWhatsApp } from "../src/bot/whatsapp-fake.ts";
import { parseConfig } from "../src/config.ts";
import { openDb } from "../src/db/connection.ts";
import { Repo } from "../src/db/queries.ts";
import { createLogger } from "../src/logger.ts";
import { Settings } from "../src/settings.ts";
import { Protection } from "../src/protection.ts";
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
  /** Anti-ban alerts, as they would go to the alert URL. */
  const alerts: string[] = [];
  const protection = new Protection({ repo, logger, alert: (text) => void alerts.push(text) });
  /** Read receipts (and anything else) scheduled for later: run them with runScheduled(). */
  const scheduled: { ms: number; fn: () => void }[] = [];
  const schedule = (ms: number, fn: () => void) => void scheduled.push({ ms, fn });
  const runScheduled = async () => {
    for (const s of scheduled.splice(0)) s.fn();
    await new Promise((r) => setImmediate(r));
  };
  const bot = new Bot({ repo, wa, config, settings, logger, sleep, random: () => 0.5, protection, schedule });
  const outbox = new OutboxWorker({ repo, wa, config, settings, logger, sleep, random: () => 0.5, guard: protection });
  const advance = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const setNow = (iso: string) => {
    clock.now = new Date(iso);
  };
  /**
   * Send everything queued, moving the clock forward to each message's send time
   * (past warm delays, cold gaps and quiet hours).
   */
  const flush = async () => {
    for (let i = 0; i < 400; i++) {
      const result = await outbox.step();
      if (result === "sent" || result === "failed" || result === "skipped") continue;
      if (result !== "waiting" && result !== "quiet" && result !== "held") break;
      const next = outbox.nextDueAt();
      if (!next || next.getTime() <= clock.now.getTime()) break;
      clock.now = next;
    }
  };
  /**
   * Run every queued approval and rejection, moving the clock to each one's time
   * (past the random wait after the decision and WhatsApp's limits).
   */
  const runDecisions = async () => {
    for (let i = 0; i < 200; i++) {
      const result = await bot.processGroupOps();
      if (result === "ran" || result === "dropped") continue;
      if (result !== "waiting") break;
      const due = repo.pendingGroupOps().map((o) => o.notBefore ?? o.createdAt).sort()[0];
      const hold = protection.allBlockedUntil();
      const next = Math.max(due ? new Date(due).getTime() : 0, bot.groupOpWaitUntil()?.getTime() ?? 0, hold?.getTime() ?? 0);
      if (next <= clock.now.getTime()) break;
      clock.now = new Date(next);
    }
  };
  /** The applicant writes; then the quiet period passes and the bot settles it. */
  const reply = async (text: string, fromJid = "111111111111111@lid", altJid?: string) => {
    await bot.handleText({ fromJid, altJid, text });
    clock.now = new Date(clock.now.getTime() + 10 * 60_000);
    await bot.processQuiet();
  };
  const limiter = new LoginLimiter(() => clock.now.getTime());
  const app = createApp({ repo, bot, wa, settings, config, logger, limiter, secureCookies: false, protection });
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
  /** Everything waiting in the outbox, oldest first (ignores the send time). */
  const queued = () =>
    (repo.db.prepare("SELECT id, COALESCE(purpose, kind) AS kind, to_jid AS toJid, body, not_before AS notBefore FROM outbox WHERE sent_at IS NULL AND cancelled_at IS NULL ORDER BY id").all() as {
      id: number;
      kind: string;
      toJid: string;
      body: string;
      notBefore: string | null;
    }[]);
  return { queued, runDecisions, clock, config, settings, repo, wa, logger, bot, outbox, sleeps, advance, setNow, flush, reply, app, web, limiter, protection, alerts, scheduled, runScheduled };
}

export const HOUR = 3_600_000;
