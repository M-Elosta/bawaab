// The daily job (after Fajr) and the minute ticker that starts it.
import type { Bot, ReconcileResult } from "../bot/handlers.ts";
import { summaryMessage } from "../bot/messages.ts";
import { MAX_SEND_ATTEMPTS } from "../bot/outbox.ts";
import { phoneToJid, type WhatsApp } from "../bot/whatsapp.ts";
import type { Config } from "../config.ts";
import type { BotSettings } from "../settings.ts";
import { isExpired, isFormUnanswered } from "../core/deadlines.ts";
import { addDays, addHours, formatLocal, localDate } from "../core/time.ts";
import type { Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import { fajrTime, shouldRunDaily } from "./fajr.ts";

export interface DailyDeps {
  settings: BotSettings;
  repo: Repo;
  bot: Bot;
  wa: WhatsApp;
  config: Config;
  logger: Logger;
}

export interface DailyResult {
  reconcile: ReconcileResult;
  blacklisted: number;
  reminders: number;
  expired: number;
  wiped: number;
  summary: string;
}

/** Run every step once, in order. */
export async function runDailyJob(deps: DailyDeps): Promise<DailyResult> {
  const { repo, bot, config, logger } = deps;
  const now = repo.now();
  logger.info("daily job started");

  // 1. Reconcile with WhatsApp's pending request list.
  const reconcile = await bot.reconcile();

  // 2. Blacklist sweep: reject open applications (in enabled groups) that now match the blacklist.
  let blacklisted = 0;
  for (const app of repo.listOpenApplications()) {
    if (!deps.settings.groups.isEnabled(app.groupJid)) continue;
    const entry = repo.findBlacklisted({ phone: app.phone, andrewId: app.andrewId, groupJid: app.groupJid });
    if (!entry) continue;
    const result = await bot.decide(app.id, "reject", "REJECTED", {
      actor: "bot",
      action: "blacklisted",
      detail: `Matches a blacklisted ${entry.kind === "phone" ? "phone number" : "Andrew ID"}. Rejected without a message.`,
    });
    if (result.ok) {
      repo.recordBlacklistHit(entry.id);
      blacklisted++;
    }
  }

  // 3. No reminders: nobody who hasn't written gets a second message. (Kept in the
  //    result for the summary, always 0.)
  const reminders = 0;
  const timing = deps.settings.timing();
  const enabled = (jid: string) => deps.settings.groups.isEnabled(jid);

  // 4. The deadline. Never wrote: reject in WhatsApp, state EXPIRED, no message
  //    (through the group-operation queue). Wrote, but never answered the intro with
  //    the form: a person decides (Needs review). Only for enabled groups.
  //    While replies are switched off, nobody is closed, and that time doesn't count
  //    toward anyone's deadline.
  let expired = 0;
  const receivingOff = deps.settings.receivingOff?.() ?? false;
  const off = deps.settings.receiveOffPeriods?.() ?? [];
  for (const app of receivingOff ? [] : repo.listApplications("WAITING_REPLY", -1)) {
    if (!enabled(app.groupJid)) continue;
    // Already decided by hand (waiting its random time): leave it alone.
    if (repo.pendingGroupOpFor(app.id)) continue;
    const deadline = timing.replyDeadlineHours;
    if (isExpired(app, now, deadline, off)) {
      const result = await bot.decide(app.id, "reject", "EXPIRED", {
        actor: "bot",
        action: "expired",
        detail: `No reply within ${deadline} hours of the first message. Rejected without a message.`,
        message: null,
      });
      if (result.ok) expired++;
      continue;
    }
    const lastIn = repo.listMessages(app.id).filter((m) => m.direction === "in").at(-1)?.at;
    if (isFormUnanswered(app, lastIn, now, deadline, off)) await bot.formUnanswered(app);
  }

  // 5. Retention: wipe personal fields of old closed applications.
  const wiped = repo.wipeClosedBefore(addDays(now, -config.RETENTION_DAYS).toISOString());

  // 6. Summary to the admin.
  const lastRunAt = repo.getMeta("last_daily_run_at") ?? addHours(now, -24).toISOString();
  const counts = repo.countByState();
  const capHitOn = repo.getMeta("cap_hit_on");
  const capHitSinceLastRun = !!capHitOn && capHitOn >= localDate(new Date(lastRunAt), config.TZ);
  const summary = summaryMessage(
    {
      newCount: repo.countRequestedSince(lastRunAt),
      needReview: counts.NEEDS_REVIEW,
      needHuman: counts.NEEDS_HUMAN,
      expired,
      waitingForCap: capHitSinceLastRun ? repo.countUnsent(MAX_SEND_ATTEMPTS) : 0,
      failedMessages: repo.countFailed(MAX_SEND_ATTEMPTS),
    },
    config.DASHBOARD_URL,
  );
  repo.enqueue({ kind: "summary", toJid: phoneToJid(config.ADMIN_PHONE), body: summary, applicationId: null });

  // 7. Remember when we ran.
  repo.setMeta("last_daily_run_at", now.toISOString());
  const result: DailyResult = { reconcile, blacklisted, reminders, expired, wiped, summary };
  repo.setMeta("last_daily_result", JSON.stringify(result));
  logger.info(result, "daily job done");
  return result;
}

/**
 * Checks once a minute whether the daily job should run. Also runs it when
 * `npm run daily-now` asks (meta.daily_run_requested).
 */
export class DailyScheduler {
  private readonly deps: DailyDeps;
  private running = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: DailyDeps) {
    this.deps = deps;
  }

  todaysFajr(): Date {
    const { repo, config } = this.deps;
    return fajrTime(localDate(repo.now(), config.TZ), config.LAT, config.LNG, config.FAJR_OFFSET_MINUTES);
  }

  /** One check. Returns what happened, for tests. */
  async tick(): Promise<"ran" | "ran-manual" | "waiting" | "offline" | "busy"> {
    const { repo, wa, config } = this.deps;
    if (this.running) return "busy";
    const now = repo.now();
    const today = localDate(now, config.TZ);
    const manual = repo.getMeta("daily_run_requested");
    const due = shouldRunDaily(now, this.todaysFajr(), repo.getMeta("last_daily_run"), today);
    if (!manual && !due) return "waiting";
    // The job needs WhatsApp (reconcile, reject). Wait until connected; it runs as soon as we are.
    if (!wa.isConnected()) return "offline";

    this.running = true;
    try {
      await runDailyJob(this.deps);
      if (due) repo.setMeta("last_daily_run", today);
      if (manual) repo.deleteMeta("daily_run_requested");
      return due ? "ran" : "ran-manual";
    } finally {
      this.running = false;
    }
  }

  start(): void {
    const { logger, config } = this.deps;
    logger.info(`Today's Fajr: ${formatLocal(this.todaysFajr().toISOString(), config.TZ)} (${config.TZ}). The daily job runs after it.`);
    const check = () => {
      this.tick().catch((err: unknown) => logger.error({ err }, "daily job failed"));
    };
    check();
    this.timer = setInterval(check, 60_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
