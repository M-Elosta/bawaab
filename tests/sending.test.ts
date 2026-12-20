// Part A, sending rules: quiet hours, cold and warm messages, bell-curve delays.
import { describe, expect, it } from "vitest";
import { NEXT_COLD_KEY } from "../src/bot/outbox.ts";
import { isExpired } from "../src/core/deadlines.ts";
import { inQuietHours, isColdMessage, nextSendTime, quietHoursEnd } from "../src/core/sending.ts";
import { gaussianBetween, normalQuantile, pick, validateTiming } from "../src/core/timing.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const TZ = "Asia/Qatar";
const QUIET = { start: "23:00", end: "08:00" };
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
/** A Qatar local time (UTC+3) as a Date. */
const qatar = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+03:00`);

describe("bell-curve (Gaussian) picks", () => {
  it("is centred: 0.5 gives the middle, and the curve is symmetric", () => {
    expect(normalQuantile(0.5)).toBe(0);
    expect(normalQuantile(0.975)).toBeCloseTo(1.96, 2);
    expect(normalQuantile(0.025)).toBeCloseTo(-1.96, 2);
    expect(gaussianBetween(10, 180, () => 0.5)).toBe(95);
    expect(pick({ min: 3, max: 20 }, () => 0.5)).toBe(12); // 11.5 rounded
  });

  it("always stays inside the range, even at the extremes", () => {
    for (const r of [0, 1e-12, 0.001, 0.2, 0.8, 0.999, 0.999999999]) {
      const v = gaussianBetween(10, 180, () => r);
      expect(v).toBeGreaterThanOrEqual(10);
      expect(v).toBeLessThanOrEqual(180);
    }
    expect(gaussianBetween(5, 5, () => 0.9)).toBe(5);
  });

  it("most picks land near the middle, unlike a flat pick", () => {
    let seed = 42;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const values = Array.from({ length: 5000 }, () => gaussianBetween(0, 600, random));
    const middleThird = values.filter((v) => v >= 200 && v <= 400).length / values.length;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    expect(middleThird).toBeGreaterThan(0.6); // a flat pick would give about 0.33
    expect(mean).toBeGreaterThan(285);
    expect(mean).toBeLessThan(315);
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThanOrEqual(600);
  });
});

describe("quiet hours (pure)", () => {
  it("covers 23:00 to 08:00 across midnight", () => {
    expect(inQuietHours(qatar("2026-12-10", "22:59"), TZ, QUIET)).toBe(false);
    expect(inQuietHours(qatar("2026-12-10", "23:00"), TZ, QUIET)).toBe(true);
    expect(inQuietHours(qatar("2026-12-11", "03:00"), TZ, QUIET)).toBe(true);
    expect(inQuietHours(qatar("2026-12-11", "07:59"), TZ, QUIET)).toBe(true);
    expect(inQuietHours(qatar("2026-12-11", "08:00"), TZ, QUIET)).toBe(false);
    expect(inQuietHours(qatar("2026-12-11", "12:00"), TZ, { start: "08:00", end: "08:00" })).toBe(false);
    expect(inQuietHours(qatar("2026-12-11", "13:30"), TZ, { start: "13:00", end: "14:00" })).toBe(true);
  });

  it("knows when they end", () => {
    expect(quietHoursEnd(qatar("2026-12-10", "23:30"), TZ, QUIET)).toEqual(qatar("2026-12-11", "08:00"));
    expect(quietHoursEnd(qatar("2026-12-11", "02:00"), TZ, QUIET)).toEqual(qatar("2026-12-11", "08:00"));
    expect(quietHoursEnd(qatar("2026-12-11", "09:00"), TZ, QUIET)).toBeUndefined();
  });

  it("pushes the next send time to the end of the quiet hours", () => {
    const now = qatar("2026-12-10", "23:30");
    expect(nextSendTime({ now, tz: TZ, quiet: QUIET, warmDue: now })).toEqual(qatar("2026-12-11", "08:00"));
    const noon = qatar("2026-12-11", "12:00");
    expect(nextSendTime({ now: noon, tz: TZ, quiet: QUIET, coldDue: noon, coldAllowedFrom: qatar("2026-12-11", "13:00") })).toEqual(qatar("2026-12-11", "13:00"));
    expect(nextSendTime({ now: noon, tz: TZ, quiet: QUIET })).toBeUndefined();
  });
});

describe("cold and warm messages (pure)", () => {
  it("intros, reminders and expired are cold; replies are warm", () => {
    for (const kind of ["intro", "reminder", "reask", "expired"]) expect(isColdMessage(kind, true), kind).toBe(true);
    for (const kind of ["received", "also_received", "message", "alert", "summary"]) expect(isColdMessage(kind, false), kind).toBe(false);
    expect(isColdMessage("approved", true)).toBe(false);
    expect(isColdMessage("approved", false)).toBe(true);
    expect(isColdMessage("rejected", false)).toBe(true);
  });
});

describe("the outbox follows the sending rules", () => {
  it("sends nothing in the quiet hours, then goes after 08:00", async () => {
    const t = setup({ start: qatar("2026-12-10", "23:30").toISOString() });
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "a", applicationId: null });
    t.repo.enqueue({ kind: "summary", toJid: "b@s.whatsapp.net", body: "b", applicationId: null });
    t.advance(30 * 60_000);
    expect(await t.outbox.step()).toBe("quiet");
    expect(t.wa.sent).toEqual([]);
    // Each reply held by the night gets its own random time after 08:00 (5 to 180
    // minutes; random 0.5: about 09:33), not 08:00 for all of them.
    expect(t.outbox.nextDueAt()).toEqual(qatar("2026-12-11", "09:33"));
    t.setNow(qatar("2026-12-11", "08:00").toISOString());
    expect(await t.outbox.step()).toBe("waiting");
    await t.flush();
    expect(t.wa.sent.map((m) => m.text)).toEqual(["a", "b"]);
    // Then still 3 to 20 minutes between replies, so never both at once.
    const sentAt = t.repo.db.prepare("SELECT sent_at FROM outbox ORDER BY id").all() as { sent_at: string }[];
    expect(sentAt.map((r) => r.sent_at)).toEqual([qatar("2026-12-11", "09:33").toISOString(), qatar("2026-12-11", "09:45").toISOString()]);
  });

  it("keeps a long gap between cold messages: 1 to 3 hours", async () => {
    const t = setup();
  t.settings.setTiming({ ...t.settings.timing(), openerDelayMin: { min: 1, max: 1 } }); // the opener a minute after the request
    for (const lid of ["1@lid", "2@lid"]) await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: lid, action: "created" });
    t.advance(2 * 60_000); // past the opener delay
    expect(await t.outbox.step()).toBe("sent");
    const firstAt = t.clock.now.getTime();
    // random 0.5: the middle of 60 to 180 minutes = 120 minutes.
    expect(t.repo.getMeta(NEXT_COLD_KEY)).toBe(new Date(firstAt + 120 * 60_000).toISOString());
    expect(await t.outbox.step()).toBe("waiting");
    expect(t.outbox.nextDueAt()?.getTime()).toBe(firstAt + 120 * 60_000);
    t.advance(119 * 60_000);
    expect(await t.outbox.step()).toBe("waiting");
    t.advance(60_000);
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent.map((m) => m.to)).toEqual(["1@lid", "2@lid"]);
  });

  it("warm messages wait 3 to 20 minutes and go before cold ones", async () => {
    const t = setup();
  t.settings.setTiming({ ...t.settings.timing(), openerDelayMin: { min: 1, max: 1 } }); // the opener a minute after the request
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    t.repo.enqueue({ kind: "message", toJid: "2@lid", body: "hello from the dashboard", applicationId: null });
    expect(await t.outbox.step()).toBe("waiting");
    const warm = t.queued().find((m) => m.kind === "message")!;
    // random 0.5: the middle of 3 to 20 minutes = 11.5, rounded to 12.
    expect(warm.notBefore).toBe(new Date(new Date("2026-12-10T09:00:00.000Z").getTime() + 12 * 60_000).toISOString());
    t.advance(15 * 60_000); // both are due now
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent[0]?.text).toBe("hello from the dashboard");
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent[1]?.to).toBe("1@lid");
  });

  it("approval and rejection messages are warm only for people who wrote to the bot", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    const id = t.repo.listApplications()[0]!.id;
    t.repo.enqueue({ kind: "rejected", toJid: "1@lid", body: "no", applicationId: id });
    t.repo.addMessage(id, "in", "hi");
    t.repo.enqueue({ kind: "approved", toJid: "1@lid", body: "yes", applicationId: id });
    const rows = t.repo.db.prepare("SELECT COALESCE(purpose, kind) AS kind, cold FROM outbox ORDER BY id").all();
    expect(rows).toEqual([
      { kind: "opener", cold: 1 },
      { kind: "rejected", cold: 1 },
      { kind: "approved", cold: 0 },
    ]);
  });

  it("the reply deadline counts from when the first message (the opener) was actually sent", async () => {
    const t = setup({ start: qatar("2026-12-10", "23:30").toISOString() });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    const queuedAt = t.clock.now.getTime();
    await t.flush(); // waits for the quiet hours to end
    const app = t.repo.listApplications()[0]!;
    const sentAt = new Date(app.openerSentAt!).getTime();
    expect(sentAt).toBeGreaterThanOrEqual(qatar("2026-12-11", "08:00").getTime());
    expect(isExpired(app, new Date(queuedAt + 72 * HOUR), 72)).toBe(false);
    expect(isExpired(app, new Date(sentAt + 72 * HOUR - 1), 72)).toBe(false);
    expect(isExpired(app, new Date(sentAt + 72 * HOUR), 72)).toBe(true);
  });
});

describe("Timing and Status pages", () => {
  it("the Timing page edits the quiet hours and both ranges, in minutes", async () => {
    const t = setup();
    const page = await (await t.web().request("/settings/timing")).text();
    expect(page).toContain('name="quietStart" type="time" value="23:00"');
    expect(page).toContain('name="quietEnd" type="time" value="08:00"');
    expect(page).toContain('name="coldGapMin_min" type="number" min="60" max="10080" value="60"');
    expect(page).toContain("Now 1 hour to 3 hours.");
    expect(page).toContain("Now 3 minutes to 20 minutes.");
    expect(page).toContain('name="releaseColdMin_min" type="number" min="1" max="10080" value="10"');
    const base = {
      replyDeadlineDays: "3", reminderCount: "1", maxPerDay: "60", introDelaySec_min: "20", introDelaySec_max: "90", quietMin_min: "2", quietMin_max: "4",
      gapSec_min: "20", gapSec_max: "90", reminderAfterHours: "24", warmup_enabled: "1", coldGapMin_min: "90", coldGapMin_max: "150", warmDelayMin_min: "2", warmDelayMin_max: "10",
    };
    const ok = await t.web().request("/settings/timing", { method: "POST", headers: SAME, body: new URLSearchParams({ ...base, quietStart: "22:30", quietEnd: "07:00" }).toString() });
    expect(ok.status).toBe(303);
    expect(t.settings.timing()).toMatchObject({ quietHours: { start: "22:30", end: "07:00" }, coldGapMin: { min: 90, max: 150 }, warmDelayMin: { min: 2, max: 10 } });
    const bad = await t.web().request("/settings/timing", { method: "POST", headers: SAME, body: new URLSearchParams({ ...base, quietStart: "25:00", quietEnd: "07:00" }).toString() });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("Quiet hours: use times like 23:00 and 08:00.");
  });

  it("older saved timing and exports without the new settings get the defaults", () => {
    const r = validateTiming({ introDelaySec_min: "20", introDelaySec_max: "90", quietMin_min: "2", quietMin_max: "4", gapSec_min: "20", gapSec_max: "90", reminderAfterHours: "24", reminderCount: "1", replyDeadlineHours: "72", maxPerDay: "60" });
    expect(r.ok && r.timing).toMatchObject({ quietHours: QUIET, coldGapMin: { min: 60, max: 180 }, warmDelayMin: { min: 3, max: 20 }, releaseColdMin: { min: 10, max: 180 }, afterConnectMin: { min: 20, max: 60 } });
  });

  it("Status says when the quiet hours end and when the next message is due", async () => {
    const t = setup({ start: qatar("2026-12-10", "23:30").toISOString() });
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "a", applicationId: null });
    await t.outbox.step();
    const body = await (await t.web().request("/status")).text();
    expect(body).toContain("Quiet hours until 08:00");
    expect(body).toContain("<dt>Next message due</dt><dd>11 Dec 2026, 09:33</dd>"); // its own random time after 08:00
  });
});
