// Point 8: approvals and rejections are never instant. Each waits a random 20
// minutes to 4 hours after it's decided (bell curve), never in the quiet hours
// (a random time between 08:00 and 11:00 instead), then goes through the
// group-operation queue as before.
import { describe, expect, it } from "vitest";
import { Bot } from "../src/bot/handlers.ts";
import { SENDING_DEFAULTS } from "../src/core/timing.ts";
import { GROUP, setup } from "./helpers.ts";

const MIN = 60_000;
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const qatar = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+03:00`);
const PN = "97411111111@s.whatsapp.net";

/** A bot with its own random numbers. */
function botWith(t: ReturnType<typeof setup>, random: () => number) {
  return new Bot({ repo: t.repo, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger, random, protection: t.protection });
}

/** A blacklisted phone asks to join: decided (REJECTED) at once, WhatsApp only later. */
async function blacklistedRequest(t: ReturnType<typeof setup>, bot: Bot = t.bot) {
  t.repo.addBlacklist("phone", "97411111111", "spam");
  t.wa.pending.push({ jid: "1@lid", altJid: PN });
  await bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", phoneJid: PN, action: "created" });
  expect(t.repo.listApplications()[0]).toMatchObject({ state: "REJECTED", decidedBy: "bot" });
}

/** Run the queue every 15 seconds, as the app does, until `until`. */
async function tickUntil(t: ReturnType<typeof setup>, until: Date) {
  while (t.clock.now.getTime() + 15_000 <= until.getTime()) {
    t.advance(15_000);
    await t.bot.processGroupOps();
  }
}

describe("approvals and rejections are never instant", () => {
  it("a blacklisted request is not rejected within 20 minutes", async () => {
    // Every random value, including the lowest: the shortest wait is 20 minutes.
    for (const r of [0, 1e-9, 0.5, 0.9999999]) {
      const t = setup();
      await blacklistedRequest(t, botWith(t, () => r));
      const decidedAt = t.clock.now.getTime();
      expect(t.wa.updates, `random ${r}`).toEqual([]);
      const wait = new Date(t.repo.pendingGroupOps()[0]!.notBefore!).getTime() - decidedAt;
      expect(wait, `random ${r}`).toBeGreaterThanOrEqual(20 * MIN);
      expect(wait, `random ${r}`).toBeLessThanOrEqual(240 * MIN);
      await tickUntil(t, new Date(decidedAt + 20 * MIN - 1000));
      expect(t.wa.updates, `random ${r}`).toEqual([]);
    }
  });

  it("the wait is a bell curve over 20 minutes to 4 hours, then the reject goes through the queue", async () => {
    const t = setup(); // random 0.5: the middle, 130 minutes
    await blacklistedRequest(t);
    const decidedAt = t.clock.now.getTime();
    expect(t.repo.pendingGroupOps()[0]!.notBefore).toBe(new Date(decidedAt + 130 * MIN).toISOString());
    await tickUntil(t, new Date(decidedAt + 130 * MIN - 1000));
    expect(t.wa.updates).toEqual([]);
    await tickUntil(t, new Date(decidedAt + 130 * MIN + 15_000));
    expect(t.wa.updates).toEqual([{ groupJid: GROUP, requesterJid: "1@lid", action: "reject" }]);
    expect(t.repo.pendingGroupOps()).toEqual([]);
    expect(t.repo.listEvents(1).map((e) => e.action)).toContain("whatsapp_rejected");
  });

  it("a blacklisted request is not rejected at night: it goes between 08:00 and 11:00", async () => {
    // 21:00 in Doha: 130 minutes later is 23:10, in the quiet hours (23:00 to 08:00).
    for (const start of [qatar("2026-12-10", "21:00"), qatar("2026-12-10", "23:30"), qatar("2026-12-11", "03:00")]) {
      const t = setup({ start: start.toISOString() });
      await blacklistedRequest(t);
      const morning = "2026-12-11";
      const at = new Date(t.repo.pendingGroupOps()[0]!.notBefore!).getTime();
      expect(at, start.toISOString()).toBeGreaterThan(qatar(morning, "08:00").getTime());
      expect(at, start.toISOString()).toBeLessThanOrEqual(qatar(morning, "11:00").getTime());
      // All night long, every 15 seconds: nothing reaches WhatsApp.
      await tickUntil(t, qatar(morning, "08:00"));
      expect(t.wa.updates, start.toISOString()).toEqual([]);
      await t.runDecisions();
      expect(t.wa.updates).toHaveLength(1);
      expect(t.clock.now.getTime()).toBeGreaterThan(qatar(morning, "08:00").getTime());
      expect(t.clock.now.getTime()).toBeLessThanOrEqual(qatar(morning, "11:00").getTime());
    }
  });

  it("a retry that comes due in the quiet hours waits for the morning too", async () => {
    const t = setup({ start: qatar("2026-12-10", "22:40").toISOString() });
    t.settings.setTiming({ ...t.settings.timing(), decisionDelayMin: { min: 15, max: 15 } });
    await blacklistedRequest(t);
    t.wa.queuedResults.push({ ok: false, gone: false, error: "rate-overlimit" });
    await tickUntil(t, qatar("2026-12-10", "22:56"));
    expect(t.wa.updates).toHaveLength(1); // tried at 22:55; WhatsApp limited it: wait 10 minutes, to 23:05
    await tickUntil(t, qatar("2026-12-11", "08:00"));
    expect(t.wa.updates).toHaveLength(1); // not tried again at night
    const at = new Date(t.repo.pendingGroupOps()[0]!.notBefore!).getTime();
    expect(at).toBeGreaterThan(qatar("2026-12-11", "08:00").getTime());
    expect(at).toBeLessThanOrEqual(qatar("2026-12-11", "11:00").getTime());
  });

  it("an approval from the dashboard waits too, and Status lists it with about when it goes", async () => {
    const t = setup();
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.reply("Name: Sample Applicant\nAndrew ID: sample1\nGraduation year: 2028", "1@lid");
    const res = await t.web().request("/applications/1/action", { method: "POST", headers: SAME, body: "action=approve" });
    expect(res.headers.get("location")).toBe("/applications/1?done=queued");
    expect(t.wa.updates).toEqual([]);
    expect(t.repo.getApplication(1)!.state).toBe("NEEDS_REVIEW");
    const status = await (await t.web().request("/status")).text();
    expect(status).toContain("Each waits 20 minutes to 4 hours after the decision, never in the quiet hours");
    expect(status).toContain("<caption>Approvals and rejections waiting (1): about when each goes to WhatsApp</caption>");
    expect(status).toContain('<tr><td class="first">Applicant #1</td><td data-label="Action">approve</td>');
    await t.runDecisions();
    expect(t.repo.getApplication(1)!.state).toBe("APPROVED");
  });
});

describe("the wait on the Timing page", () => {
  it("is shown, editable, at least a minute, and older saved timing gets the default", async () => {
    const t = setup();
    const page = await (await t.web().request("/settings/timing")).text();
    expect(page).toContain('name="decisionDelayMin_min" type="number" min="1" max="10080" value="20"');
    expect(page).toContain('name="decisionDelayMin_max" type="number" min="1" max="10080" value="240"');
    const base = { replyDeadlineDays: "3", maxPerDay: "60", quietMin_min: "2", quietMin_max: "4", gapSec_min: "20", gapSec_max: "90", warmup_enabled: "1" };
    const instant = new URLSearchParams({ ...base, decisionDelayMin_min: "0", decisionDelayMin_max: "0" });
    const refused = await t.web().request("/settings/timing", { method: "POST", headers: SAME, body: instant.toString() });
    expect(await refused.text()).toContain("must be between 1 and 10080");
    const custom = new URLSearchParams({ ...base, decisionDelayMin_min: "30", decisionDelayMin_max: "60" });
    expect((await t.web().request("/settings/timing", { method: "POST", headers: SAME, body: custom.toString() })).status).toBe(303);
    expect(t.settings.timing().decisionDelayMin).toEqual({ min: 30, max: 60 });
    // Timing saved before this setting existed: the default.
    const old = { ...t.settings.timing() } as Record<string, unknown>;
    delete old.decisionDelayMin;
    t.repo.setMeta("timing", JSON.stringify(old));
    expect(t.settings.timing().decisionDelayMin).toEqual(SENDING_DEFAULTS.decisionDelayMin);
  });
});
