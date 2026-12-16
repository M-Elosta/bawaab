// The two switches on Status (Send messages, Reply to messages and requests),
// the wait after linking, every timing setting on the Timing page, and no zero waits.
import { describe, expect, it } from "vitest";
import { isExpired, offMsBetween } from "../src/core/deadlines.ts";
import { parseStoredTiming, pick, SENDING_DEFAULTS, TIMING_LIMITS, validateTiming } from "../src/core/timing.ts";
import { Protection } from "../src/protection.ts";
import { runDailyJob } from "../src/scheduler/daily.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const MIN = 60_000;
const LID = "111111111111111@lid";
/** When each message actually went out, oldest first. */
const sentTimes = (t: ReturnType<typeof setup>) =>
  (t.repo.db.prepare("SELECT sent_at AS at FROM outbox WHERE sent_at IS NOT NULL ORDER BY sent_at").all() as { at: string }[]).map((r) => Date.parse(r.at));
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };

describe("after linking, nothing goes out right away", () => {
  it("the wait after a new link and Start sending is a fresh random pick from the Timing page", () => {
    const t = setup();
    const picks = [40, 55];
    const protection = new Protection({ repo: t.repo, logger: t.logger, holdMs: () => picks.shift()! * MIN });
    protection.onNewLink();
    expect(protection.pausedReason()).toBeTruthy(); // waits for Start sending
    protection.startSending();
    expect(protection.allBlockedUntil()?.getTime()).toBe(t.clock.now.getTime() + 40 * MIN);
    // A restart later picks again.
    t.advance(2 * HOUR);
    protection.onStart();
    expect(protection.allBlockedUntil()?.getTime()).toBe(t.clock.now.getTime() + 55 * MIN);
  });

  it("the wait is never under a minute, even if a pick says 0", () => {
    const t = setup();
    const protection = new Protection({ repo: t.repo, logger: t.logger, holdMs: () => 0 });
    protection.onStart();
    expect(protection.allBlockedUntil()!.getTime() - t.clock.now.getTime()).toBeGreaterThanOrEqual(MIN);
  });

  it("the default is 20 to 60 minutes, and a reply that waited still gets its own wait after it", async () => {
    expect(SENDING_DEFAULTS.afterConnectMin).toEqual({ min: 20, max: 60 });
    const t = setup();
    t.protection.onStart();
    const holdEnd = t.protection.allBlockedUntil()!.getTime();
    t.repo.enqueue({ kind: "message", toJid: "1@lid", body: "a reply", applicationId: null });
    expect(await t.outbox.step()).not.toBe("sent");
    t.setNow(new Date(holdEnd).toISOString());
    // The hold just ended: the reply doesn't go at that moment.
    expect(await t.outbox.step()).toBe("waiting");
    expect(t.outbox.nextDueAt()!.getTime()).toBeGreaterThan(holdEnd);
    expect(t.wa.sent).toEqual([]);
  });
});

describe("Send messages switch", () => {
  it("off holds messages, approvals and rejections; on again waits, then one by one", async () => {
    const t = setup();
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    t.repo.enqueue({ kind: "message", toJid: "1@lid", body: "first", applicationId: null });
    t.repo.enqueue({ kind: "message", toJid: "2@lid", body: "second", applicationId: null });
    const web = t.web("user");
    const off = await web.request("/status/sending", { method: "POST", headers: SAME, body: "on=0" });
    expect(off.headers.get("location")).toBe("/status?done=sending_off");
    expect(t.protection.sendingOff()).toBe(true);
    expect(t.alerts.some((a) => a.includes("sending turned off"))).toBe(true);
    const page = await (await web.request("/status?done=sending_off")).text();
    expect(page).toContain("<dt>Send messages</dt>");
    expect(page).toContain("Turn sending on");
    t.advance(5 * HOUR);
    expect(await t.outbox.step()).toBe("paused");
    expect(t.wa.sent).toEqual([]);

    await web.request("/status/sending", { method: "POST", headers: SAME, body: "on=1" });
    expect(t.protection.sendingOff()).toBe(false);
    const holdEnd = t.protection.allBlockedUntil()!.getTime();
    expect(holdEnd).toBeGreaterThan(t.clock.now.getTime());
    await t.flush();
    const times = sentTimes(t);
    expect(t.wa.sent.map((m) => m.text)).toEqual(["first", "second"]);
    expect(times[0]!).toBeGreaterThan(holdEnd);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(3 * MIN);
  });

  it("only the user can flip it", async () => {
    const t = setup();
    const res = await t.web("agent").request("/status/sending", { method: "POST", headers: SAME, body: "on=0" });
    expect(res.status).toBe(403);
    expect(t.protection.sendingOff()).toBe(false);
    expect(await (await t.web("agent").request("/status")).text()).not.toContain("Turn sending off");
  });

  it("is saved across a restart", () => {
    const t = setup();
    t.protection.setSending(false);
    const again = new Protection({ repo: t.repo, logger: t.logger });
    expect(again.sendingOff()).toBe(true);
    expect(again.pausedReason()).toBe("Sending is turned off on the Status page.");
  });

  it("approvals wait while it's off and get a fresh wait after it's back on", async () => {
    const t = setup();
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" }, decisionDelayMin: { min: 1, max: 1 } });
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.reply("Name: Sample Applicant", LID);
    const id = t.repo.listApplications()[0]!.id;
    t.protection.setSending(false);
    await t.bot.decide(id, "approve", "APPROVED", { actor: "user", action: "approved" });
    t.advance(3 * HOUR);
    expect(await t.bot.processGroupOps()).toBe("paused");
    t.protection.setSending(true);
    t.advance(t.protection.allBlockedUntil()!.getTime() - t.clock.now.getTime());
    expect(await t.bot.processGroupOps()).toBe("waiting"); // not right away
    expect(t.wa.updates).toEqual([]);
    await t.runDecisions();
    expect(t.repo.getApplication(id)!.state).toBe("APPROVED");
  });
});

describe("Reply to messages and requests switch", () => {
  it("off: messages and join requests are kept, not read, not answered; on: handled in order", async () => {
    const t = setup();
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    const web = t.web("user");
    const off = await web.request("/status/receiving", { method: "POST", headers: SAME, body: "on=0" });
    expect(off.headers.get("location")).toBe("/status?done=receiving_off");
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleText({ fromJid: LID, text: "Name: Sample Applicant", ref: { id: "m1" } });
    await t.runScheduled();
    expect(t.repo.listApplications()).toEqual([]);
    expect(t.queued()).toEqual([]);
    expect(t.wa.reads).toEqual([]);
    expect(t.repo.countHeldIncoming()).toBe(2);
    const page = await (await web.request("/status")).text();
    expect(page).toContain("2 kept so far");
    expect(page).toContain("Turn replies on");

    t.advance(HOUR);
    const on = await web.request("/status/receiving", { method: "POST", headers: SAME, body: "on=1" });
    expect(on.headers.get("location")).toBe("/status?done=receiving_on");
    expect(t.repo.countHeldIncoming()).toBe(0);
    const app = t.repo.listApplications()[0]!;
    expect(app.requesterJid).toBe(LID);
    // They wrote before anything went to them, so they get the form as a reply, with the usual wait.
    // Their message was handled too, and replies still wait their usual random time.
    expect(app.repliedAt).not.toBeNull();
    for (const q of t.queued()) expect(q.notBefore === null || Date.parse(q.notBefore) > t.clock.now.getTime()).toBe(true);
    expect(t.wa.sent).toEqual([]);
  });

  it("the 3 days don't run while replies are off, and nobody is closed then", async () => {
    const t = setup({ start: "2026-12-10T15:00:00.000Z" });
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" }, openerDelayMin: { min: 1, max: 1 } });
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.flush();
    const app = () => t.repo.listApplications().find((a) => a.requesterJid === LID)!;
    const sent = new Date(app().openerSentAt!).getTime();
    // Replies off from 24h to 96h after the opener: 72 hours that don't count.
    t.setNow(new Date(sent + 24 * HOUR).toISOString());
    t.settings.setReceiving(false);
    const daily = () => runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    t.setNow(new Date(sent + 80 * HOUR).toISOString());
    expect((await daily()).expired).toBe(0); // past 72h on the clock, but off: nobody is closed
    t.setNow(new Date(sent + 96 * HOUR).toISOString());
    t.settings.setReceiving(true);
    expect((await daily()).expired).toBe(0); // only 24h counted so far
    t.setNow(new Date(sent + 144 * HOUR - MIN).toISOString());
    expect((await daily()).expired).toBe(0); // 72h counted less a minute
    t.setNow(new Date(sent + 144 * HOUR).toISOString());
    expect((await daily()).expired).toBe(1);
    // Even then, WhatsApp is told after the usual random wait, not right away.
    expect(app().state).toBe("WAITING_REPLY");
  });

  it("off periods are taken out of the deadline", () => {
    const start = Date.parse("2026-12-10T00:00:00Z");
    const off = [{ from: start + 10 * HOUR, to: start + 30 * HOUR }, { from: start + 50 * HOUR }];
    expect(offMsBetween(off, start, start + 60 * HOUR)).toBe(30 * HOUR);
    const app = { state: "WAITING_REPLY", openerSentAt: new Date(start).toISOString(), introSentAt: null, repliedAt: null } as never;
    expect(isExpired(app, new Date(start + 72 * HOUR), 72)).toBe(true);
    expect(isExpired(app, new Date(start + 72 * HOUR), 72, off)).toBe(false);
  });

  it("only the user can flip it", async () => {
    const t = setup();
    const res = await t.web("agent").request("/status/receiving", { method: "POST", headers: SAME, body: "on=0" });
    expect(res.status).toBe(403);
    expect(t.settings.receivingOff()).toBe(false);
  });
});

describe("every timing setting on the Timing page, big values allowed", () => {
  const base = { replyDeadlineDays: "3", maxPerDay: "60", quietMin_min: "2", quietMin_max: "4", gapSec_min: "20", gapSec_max: "90", warmup_enabled: "1" };

  it("shows every setting, open, including the wait after linking", async () => {
    const t = setup();
    const page = await (await t.web().request("/settings/timing")).text();
    expect(page).toContain("<details open>");
    for (const key of ["afterConnectMin", "openerDelayMin", "morningMin", "quietMin", "gapSec", "coldGapMin", "warmDelayMin", "releaseColdMin", "readDelaySec", "decisionDelayMin", "groupOpGapSec"]) {
      expect(page, key).toContain(`name="${key}_min"`);
      expect(page, key).toContain(`name="${key}_max"`);
    }
    expect(page).toContain('name="afterConnectMin_min" type="number" min="1" max="10080" value="20"');
    expect(page).toContain("Now 20 minutes to 1 hour.");
  });

  it("accepts big values in the same unit: hours as minutes, days as minutes", async () => {
    const t = setup();
    const form = new URLSearchParams({ ...base, decisionDelayMin_min: "600", decisionDelayMin_max: "5000", afterConnectMin_min: "120", afterConnectMin_max: "600", warmDelayMin_min: "30", warmDelayMin_max: "900" });
    const res = await t.web().request("/settings/timing", { method: "POST", headers: SAME, body: form.toString() });
    expect(res.status).toBe(303);
    expect(t.settings.timing()).toMatchObject({ decisionDelayMin: { min: 600, max: 5000 }, afterConnectMin: { min: 120, max: 600 }, warmDelayMin: { min: 30, max: 900 } });
    const page = await (await t.web().request("/settings/timing")).text();
    expect(page).toContain("Now 10 hours to 3 days 11 hours 20 minutes.");
  });

  it("refuses a zero wait anywhere", async () => {
    const t = setup();
    for (const key of ["releaseColdMin", "warmDelayMin", "openerDelayMin", "morningMin", "decisionDelayMin", "afterConnectMin"] as const) {
      expect(TIMING_LIMITS[key].min, key).toBeGreaterThanOrEqual(1);
      const form = new URLSearchParams({ ...base, [`${key}_min`]: "0", [`${key}_max`]: "5" });
      const res = await t.web().request("/settings/timing", { method: "POST", headers: SAME, body: form.toString() });
      expect(res.status, key).toBe(400);
    }
  });

  it("older saved timing with a zero wait keeps its other values, with the zero raised to 1", () => {
    const stored = JSON.stringify({ ...SENDING_DEFAULTS, quietMin: { min: 2, max: 4 }, gapSec: { min: 20, max: 90 }, reminderAfterHours: 24, reminderCount: 1, replyDeadlineHours: 72, maxPerDay: 45, introDelaySec: { min: 20, max: 90 }, releaseColdMin: { min: 0, max: 120 } });
    const defaults = { ...SENDING_DEFAULTS, quietMin: { min: 2, max: 4 }, gapSec: { min: 20, max: 90 }, reminderAfterHours: 24, reminderCount: 1, replyDeadlineHours: 72, maxPerDay: 60, introDelaySec: { min: 20, max: 90 } };
    const t = parseStoredTiming(stored, defaults);
    expect(t.maxPerDay).toBe(45); // kept, not thrown away
    expect(t.releaseColdMin).toEqual({ min: 1, max: 120 });
  });

  it("validateTiming defaults have no zero waits", () => {
    const r = validateTiming({ quietMin_min: "2", quietMin_max: "4", gapSec_min: "20", gapSec_max: "90", replyDeadlineHours: "72", maxPerDay: "60" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const [key, value] of Object.entries(r.timing)) {
      if (typeof value === "object" && value && "min" in value && key !== "introDelaySec") expect((value as { min: number }).min, key).toBeGreaterThan(0);
    }
  });
});

describe("no random wait is ever zero", () => {
  it("a pick from a range starting at 1 is never 0", () => {
    for (const r of [0, 0.000001, 0.5, 0.999999]) expect(pick({ min: 1, max: 600 }, () => r)).toBeGreaterThanOrEqual(1);
  });

  it("a reply held overnight goes after the quiet hours end, never at that exact moment", async () => {
    const t = setup({ start: "2026-12-10T21:00:00.000Z" }); // 00:00 in Qatar, inside the quiet hours
    t.settings.setTiming({ ...t.settings.timing(), morningMin: { min: 1, max: 1 } });
    t.repo.enqueue({ kind: "message", toJid: "1@lid", body: "night reply", applicationId: null });
    await t.flush();
    const quietEnd = Date.parse("2026-12-11T05:00:00.000Z"); // 08:00 in Qatar
    expect(t.wa.sent.map((m) => m.text)).toEqual(["night reply"]);
    expect(sentTimes(t)[0]!).toBeGreaterThan(quietEnd);
  });
});
