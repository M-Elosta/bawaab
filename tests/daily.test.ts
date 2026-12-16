import { describe, expect, it } from "vitest";
import { localDate } from "../src/core/time.ts";
import { DailyScheduler, runDailyJob } from "../src/scheduler/daily.ts";
import { fajrTime, shouldRunDaily } from "../src/scheduler/fajr.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const DOHA = { lat: 25.2854, lng: 51.531 };

function minutesOfDayInQatar(d: Date): number {
  const q = new Date(d.getTime() + 3 * HOUR); // Qatar is UTC+3 all year
  return q.getUTCHours() * 60 + q.getUTCMinutes();
}

describe("fajrTime", () => {
  it("is around 04:48 in Doha on 11 December", () => {
    const m = minutesOfDayInQatar(fajrTime("2026-12-11", DOHA.lat, DOHA.lng));
    expect(m).toBeGreaterThanOrEqual(4 * 60 + 40);
    expect(m).toBeLessThanOrEqual(4 * 60 + 55);
  });

  it("is around 03:15 in Doha on 21 June", () => {
    const m = minutesOfDayInQatar(fajrTime("2026-06-21", DOHA.lat, DOHA.lng));
    expect(m).toBeGreaterThanOrEqual(3 * 60 + 5);
    expect(m).toBeLessThanOrEqual(3 * 60 + 25);
  });

  it("adds the offset", () => {
    const base = fajrTime("2026-12-11", DOHA.lat, DOHA.lng);
    expect(fajrTime("2026-12-11", DOHA.lat, DOHA.lng, 10).getTime() - base.getTime()).toBe(10 * 60_000);
  });
});

describe("shouldRunDaily", () => {
  const fajr = new Date("2026-12-11T01:48:00Z");
  it("waits before Fajr, runs after, and only once per day", () => {
    expect(shouldRunDaily(new Date("2026-12-11T01:47:00Z"), fajr, "2026-12-10", "2026-12-11")).toBe(false);
    expect(shouldRunDaily(new Date("2026-12-11T01:48:00Z"), fajr, "2026-12-10", "2026-12-11")).toBe(true);
    expect(shouldRunDaily(new Date("2026-12-11T09:00:00Z"), fajr, "2026-12-11", "2026-12-11")).toBe(false);
    expect(shouldRunDaily(new Date("2026-12-11T09:00:00Z"), fajr, undefined, "2026-12-11")).toBe(true);
  });
});

/** A setup where the clock starts at a given UTC time and a request arrives with its intro sent. */
async function withWaitingApplication(start: string) {
  const t = setup({ start });
  // These tests run the daily job around Fajr (about 05:00 in Qatar), inside the quiet
  // hours. They test the job's timing, not sending, so the quiet hours are off here.
  // The opener goes right away here (no delay), so the application starts with its first message sent.
  t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" }, openerDelayMin: { min: 0, max: 0 } });
  t.wa.pending.push({ jid: LID });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
  await t.flush(); // intro sent "now"
  const scheduler = new DailyScheduler({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
  const app = () => t.repo.listApplications().find((a) => a.requesterJid === LID)!;
  return { t, scheduler, app };
}

describe("daily scheduler with a fake clock", () => {
  it("runs once after Fajr, not before, and not twice the same day", async () => {
    // 2026-12-11 01:00 UTC = 04:00 Qatar, before Fajr (~04:48).
    const { t, scheduler } = await withWaitingApplication("2026-12-11T01:00:00.000Z");
    expect(await scheduler.tick()).toBe("waiting");
    t.setNow("2026-12-11T02:00:00.000Z"); // 05:00 Qatar
    expect(await scheduler.tick()).toBe("ran");
    t.setNow("2026-12-11T10:00:00.000Z");
    expect(await scheduler.tick()).toBe("waiting");
    expect(t.repo.getMeta("last_daily_run")).toBe("2026-12-11");
    t.setNow("2026-12-12T02:00:00.000Z"); // next day after Fajr
    expect(await scheduler.tick()).toBe("ran");
  });

  it("catches up after downtime: runs once as soon as it is back", async () => {
    const { t, scheduler } = await withWaitingApplication("2026-12-08T02:00:00.000Z");
    expect(await scheduler.tick()).toBe("ran");
    // Server off for three days; back at 15:00 Qatar time.
    t.setNow("2026-12-11T12:00:00.000Z");
    expect(await scheduler.tick()).toBe("ran");
    expect(await scheduler.tick()).toBe("waiting");
  });

  it("waits for WhatsApp, then runs as soon as it is connected", async () => {
    const { t, scheduler } = await withWaitingApplication("2026-12-11T02:00:00.000Z");
    t.wa.connected = false;
    expect(await scheduler.tick()).toBe("offline");
    t.wa.connected = true;
    expect(await scheduler.tick()).toBe("ran");
  });

  it("runs when daily-now asks, without marking the day as done", async () => {
    const { t, scheduler } = await withWaitingApplication("2026-12-11T00:00:00.000Z"); // 03:00 Qatar, before Fajr
    t.repo.setMeta("daily_run_requested", "x");
    expect(await scheduler.tick()).toBe("ran-manual");
    expect(t.repo.getMeta("daily_run_requested")).toBeUndefined();
    expect(t.repo.getMeta("last_daily_run")).toBeUndefined();
    t.setNow("2026-12-11T02:00:00.000Z");
    expect(await scheduler.tick()).toBe("ran"); // the normal Fajr run still happens
  });
});

describe("reminder and expiry timing", () => {
  // Intro sent 2026-12-10 18:00 Qatar (15:00 UTC). Fajr runs at ~04:48 Qatar each day.
  const INTRO = "2026-12-10T15:00:00.000Z";

  it("no reminders; 72h after the opener with no reply: rejected in WhatsApp without a message", async () => {
    const { t, app } = await withWaitingApplication(INTRO);
    expect(app().openerSentAt).not.toBeNull();

    for (const day of ["2026-12-11", "2026-12-12", "2026-12-13"]) {
      t.setNow(`${day}T02:00:00.000Z`);
      const r = await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
      expect(r, day).toMatchObject({ reminders: 0, expired: 0 });
      await t.flush();
      expect(app().state).toBe("WAITING_REPLY");
    }
    // Only the opener ever went to them (and the daily summaries to the admin).
    expect(t.wa.sent.filter((m) => m.to === LID)).toHaveLength(1);

    t.setNow("2026-12-14T02:00:00.000Z"); // 83h: expired
    const r = await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(r.expired).toBe(1);
    // Decided now; WhatsApp is told after the random wait.
    expect(app().state).toBe("WAITING_REPLY");
    await t.runDecisions();
    expect(app()).toMatchObject({ state: "EXPIRED", decidedBy: "bot" });
    expect(t.wa.updates.at(-1)).toMatchObject({ requesterJid: LID, action: "reject" });
    await t.flush();
    expect(t.wa.sent.filter((m) => m.to === LID)).toHaveLength(1); // no "expired" message
  });

  it("expires at exactly 72h, not before", async () => {
    const { t, app } = await withWaitingApplication(INTRO);
    const sent = new Date(app().openerSentAt!).getTime(); // the opener went out after its random delay
    t.setNow(new Date(sent + 72 * HOUR - 60_000).toISOString());
    await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(app().state).toBe("WAITING_REPLY");
    t.setNow(new Date(sent + 72 * HOUR).toISOString());
    const r = await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(r.expired).toBe(1);
    await t.runDecisions();
    expect(app().state).toBe("EXPIRED");
  });

  it("never expires someone who replied (NEEDS_REVIEW), or who wrote and is in their quiet period", async () => {
    const { t, app } = await withWaitingApplication(INTRO);
    await t.bot.handleText({ fromJid: LID, text: "one moment" });
    t.setNow("2026-12-20T02:00:00.000Z");
    await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(app().state).toBe("WAITING_REPLY");
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027");
    t.setNow("2026-12-30T02:00:00.000Z");
    await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(app().state).toBe("NEEDS_REVIEW");
  });

  it("does not start the clock until the intro was actually sent", async () => {
    const t = setup({ start: INTRO });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    t.wa.connected = false; // intro stuck in the outbox
    t.setNow("2026-12-20T02:00:00.000Z");
    t.wa.connected = true;
    const r = await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(r.expired).toBe(0);
  });
});

describe("other daily steps", () => {
  it("rejects open applications that now match the blacklist", async () => {
    const { t, app } = await withWaitingApplication("2026-12-11T02:00:00.000Z");
    t.repo.updateApplication(app().id, { andrewId: "bad1" });
    t.repo.addBlacklist("andrew_id", "bad1", "added later");
    const r = await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(r.blacklisted).toBe(1);
    await t.runDecisions();
    expect(app().state).toBe("REJECTED");
  });

  it("wipes personal data of closed applications after RETENTION_DAYS", async () => {
    const { t, app } = await withWaitingApplication("2026-12-01T02:00:00.000Z");
    const id = app().id;
    t.repo.updateApplication(id, { name: "Ahmed", rawReply: "raw" });
    t.repo.transition(id, "CANCELLED", { actor: "whatsapp", action: "withdrawn" });
    t.wa.pending = []; // withdrawn: no longer pending in WhatsApp
    t.setNow("2026-12-20T02:00:00.000Z");
    expect((await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger })).wiped).toBe(0);
    t.setNow("2027-01-01T02:00:00.000Z");
    expect((await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger })).wiped).toBe(1);
    expect(t.repo.getApplication(id)).toMatchObject({ name: null, rawReply: null, state: "CANCELLED" });
  });

  it("queues a summary to the admin with the dashboard link", async () => {
    const { t } = await withWaitingApplication("2026-12-11T02:00:00.000Z");
    t.wa.sent = [];
    const r = await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(r.summary).toBe("Bawwab: 1 new, 0 need review, 0 need a human, 0 expired. https://bawwab.example.ts.net");
    await t.flush();
    expect(t.wa.sent).toEqual([{ to: "97499999999@s.whatsapp.net", text: r.summary }]);
  });

  it("mentions messages held back by the daily cap", async () => {
    const t = setup({ start: "2026-12-10T19:00:00.000Z", env: { MAX_MESSAGES_PER_DAY: "1" } });
    t.repo.enqueue({ kind: "summary", toJid: "1@s.whatsapp.net", body: "a", applicationId: null });
    t.repo.enqueue({ kind: "summary", toJid: "2@s.whatsapp.net", body: "b", applicationId: null });
    await t.flush(); // sends 1, then capped
    expect(t.repo.getMeta("cap_hit_on")).toBe(localDate(t.clock.now));
    const r = await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(r.summary).toContain("waiting because the daily sending limit was reached");
  });
});
