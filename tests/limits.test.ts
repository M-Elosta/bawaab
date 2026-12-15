// Part 3, timing and limits: when openers go, the morning window, openers a day
// (fewer for a new number, extras roll over), the reply-rate pause.
import { describe, expect, it } from "vitest";
import { Bot } from "../src/bot/handlers.ts";
import { openersPerDay, replyRate } from "../src/antiban/new-contacts.ts";
import { NEW_LINK_KEY } from "../src/protection.ts";
import { SENDING_DEFAULTS } from "../src/core/timing.ts";
import { GROUP, setup } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const qatar = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+03:00`);

/** A bot with its own random numbers. */
function botWith(t: ReturnType<typeof setup>, random: () => number) {
  return new Bot({ repo: t.repo, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger, random, protection: t.protection });
}

describe("when the opener goes", () => {
  it("30 minutes to 3 hours after the join request (bell curve, clamped)", async () => {
    for (const [r, minutes] of [[0.5, 105], [0, 30], [0.9999999, 180]] as const) {
      const t = setup();
      await botWith(t, () => r).handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
      expect(new Date(t.queued()[0]!.notBefore!).getTime() - t.clock.now.getTime(), `random ${r}`).toBe(minutes * MIN);
    }
  });

  it("a request at night gets its opener between 08:00 and 11:00, never exactly 08:00", async () => {
    for (const r of [0, 1e-9, 0.5, 0.9999999]) {
      const t = setup({ start: qatar("2026-12-10", "23:30").toISOString() });
      await botWith(t, () => r).handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
      const at = new Date(t.queued()[0]!.notBefore!).getTime();
      expect(at, `random ${r}`).toBeGreaterThan(qatar("2026-12-11", "08:00").getTime());
      expect(at, `random ${r}`).toBeLessThanOrEqual(qatar("2026-12-11", "11:00").getTime());
    }
  });

  it("the opener delay is editable on the Timing page", async () => {
    const t = setup();
    const page = await (await t.web().request("/settings/timing")).text();
    for (const name of ["openerDelayMin_min", "morningMin_min", "readDelaySec_min", "groupOpGapSec_min", "openersPerDayNew", "openersPerDay", "newNumberDays"]) {
      expect(page, name).toContain(`name="${name}"`);
    }
    expect(page).not.toContain('name="introDelaySec_min"'); // no longer used
    const body = new URLSearchParams({
      replyDeadlineDays: "3", maxPerDay: "60", quietMin_min: "2", quietMin_max: "4", gapSec_min: "20", gapSec_max: "90", warmup_enabled: "1",
      openerDelayMin_min: "40", openerDelayMin_max: "40", openersPerDayNew: "2", openersPerDay: "4", newNumberDays: "10",
    });
    expect((await t.web().request("/settings/timing", { method: "POST", headers: SAME, body: body.toString() })).status).toBe(303);
    expect(t.settings.timing()).toMatchObject({ openerDelayMin: { min: 40, max: 40 }, openersPerDayNew: 2, openersPerDay: 4, newNumberDays: 10, morningMin: SENDING_DEFAULTS.morningMin });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    expect(new Date(t.queued()[0]!.notBefore!).getTime() - t.clock.now.getTime()).toBe(40 * MIN);
  });
});

describe("openers a day", () => {
  it("3 for the first 14 days after a new link, then 5 (pure)", () => {
    const limits = { openersPerDayNew: 3, openersPerDay: 5, newNumberDays: 14 };
    const linked = Date.parse("2026-12-01T00:00:00Z");
    expect(openersPerDay(linked + 13 * DAY, linked, limits)).toBe(3);
    expect(openersPerDay(linked + 14 * DAY, linked, limits)).toBe(5);
    expect(openersPerDay(linked, undefined, limits)).toBe(5);
  });

  /** Openers sent, counted by local day. */
  function perDay(t: ReturnType<typeof setup>): Record<string, number> {
    const rows = t.repo.db.prepare("SELECT sent_at FROM outbox WHERE COALESCE(purpose, kind) = 'opener' AND sent_at IS NOT NULL").all() as { sent_at: string }[];
    const out: Record<string, number> = {};
    for (const r of rows) {
      const day = new Date(new Date(r.sent_at).getTime() + 3 * HOUR).toISOString().slice(0, 10);
      out[day] = (out[day] ?? 0) + 1;
    }
    return out;
  }

  async function sixRequests(t: ReturnType<typeof setup>) {
    for (let i = 1; i <= 6; i++) await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: `${i}@lid`, action: "created" });
  }

  it("a new number: at most 3 a day, the rest roll over to the next day", async () => {
    const t = setup({ start: qatar("2026-12-10", "07:00").toISOString() });
    t.repo.setMeta(NEW_LINK_KEY, qatar("2026-12-09", "12:00").toISOString());
    await sixRequests(t);
    await t.flush();
    expect(perDay(t)).toEqual({ "2026-12-10": 3, "2026-12-11": 3 });
  });

  it("after 14 days: at most 5 a day", async () => {
    const t = setup({ start: qatar("2026-12-10", "07:00").toISOString() });
    t.repo.setMeta(NEW_LINK_KEY, qatar("2026-11-20", "12:00").toISOString());
    await sixRequests(t);
    await t.flush();
    expect(perDay(t)).toEqual({ "2026-12-10": 5, "2026-12-11": 1 });
  });

  it("Status shows today's count and the limit", async () => {
    const t = setup();
    t.repo.setMeta(NEW_LINK_KEY, t.clock.now.toISOString());
    const body = await (await t.web().request("/status")).text();
    expect(body).toContain("<dt>Today</dt><dd>0 of 3");
    expect(body).toContain("not enough openers yet");
  });
});

describe("the reply rate", () => {
  /** n openers sent `daysAgo` days ago, the first `replied` of which got a reply. */
  function sentOpeners(t: ReturnType<typeof setup>, n: number, replied: number, daysAgo = 2) {
    const sentAt = new Date(t.clock.now.getTime() - daysAgo * DAY).toISOString();
    for (let i = 0; i < n; i++) {
      const app = t.repo.createApplication({ groupJid: GROUP, requesterJid: `old${i}@lid`, state: "WAITING_REPLY", actor: "bot" });
      const id = t.repo.enqueue({ kind: "opener", toJid: app.requesterJid, body: "hi", applicationId: app.id });
      t.repo.db.prepare("UPDATE outbox SET sent_at = ? WHERE id = ?").run(sentAt, id);
      if (i < replied) t.repo.updateApplication(app.id, { repliedAt: new Date(new Date(sentAt).getTime() + HOUR).toISOString() });
    }
  }

  it("counts the last 10 openers that had a day to get a reply (pure)", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    const o = (daysAgo: number, replied: boolean) => ({ sentAt: now - daysAgo * DAY, repliedAt: replied ? now - daysAgo * DAY + HOUR : null });
    expect(replyRate(Array.from({ length: 9 }, () => o(2, false)), now)).toBeUndefined();
    expect(replyRate([...Array.from({ length: 3 }, () => o(2, true)), ...Array.from({ length: 7 }, () => o(2, false))], now)).toBe(0.3);
    // Openers from the last day don't count yet.
    expect(replyRate([...Array.from({ length: 10 }, () => o(0.5, false)), ...Array.from({ length: 10 }, () => o(3, true))], now)).toBe(1);
  });

  it("under 30%: openers pause for 24 hours, with an alert; replies still go", async () => {
    const t = setup();
    sentOpeners(t, 10, 2);
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "new@lid", action: "created" });
    t.repo.enqueue({ kind: "message", toJid: "someone@lid", body: "a reply", applicationId: null });
    await t.outbox.step(); // the outbox looks at the openers: too few replies
    expect(t.alerts.some((a) => a.includes("openers paused for 24 hours") && a.includes("Only 20%"))).toBe(true);
    const status = await (await t.web().request("/status")).text();
    expect(status).toContain("20% of the last 10 got a reply");
    expect(status).toContain("Openers paused until");
    const pausedUntil = new Date(t.repo.getMeta("openers_paused_until")!).getTime();
    expect(pausedUntil - t.clock.now.getTime()).toBe(DAY);
    await t.flush();
    // The reply went first, the opener only after the pause.
    const sent = t.repo.db.prepare("SELECT to_jid, sent_at FROM outbox WHERE sent_at IS NOT NULL AND to_jid IN ('new@lid', 'someone@lid') ORDER BY sent_at").all() as {
      to_jid: string;
      sent_at: string;
    }[];
    expect(sent.map((r) => r.to_jid)).toEqual(["someone@lid", "new@lid"]);
    expect(new Date(sent[0]!.sent_at).getTime()).toBeLessThan(pausedUntil);
    expect(new Date(sent[1]!.sent_at).getTime()).toBeGreaterThanOrEqual(pausedUntil);
  });

  it("30% or more: no pause", async () => {
    const t = setup();
    sentOpeners(t, 10, 3);
    expect(t.protection.openerStatus(t.settings.timing(), t.config.TZ)).toMatchObject({ replyRate: 0.3, pausedUntil: undefined });
    expect(t.alerts).toEqual([]);
  });
});
