// Part B, anti-ban protections. Fake WhatsApp, fake clock.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyGroupOpError, groupOpWaitUntil } from "../src/antiban/group-ops.ts";
import { HealthMonitor, riskLevel } from "../src/antiban/health.ts";
import { TimelockGuard } from "../src/antiban/timelock.ts";
import { typingMs } from "../src/core/sending.ts";
import { DEFAULT_TEXTS, pickIntro, validateTexts } from "../src/core/texts.ts";
import { Protection } from "../src/protection.ts";
import { NEXT_WARM_KEY } from "../src/bot/outbox.ts";
import { GROUP, setup } from "./helpers.ts";

const MIN = 60_000;
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };

function clock(start = Date.parse("2026-12-10T09:00:00Z")) {
  const c = { t: start, now: () => c.t, advance: (ms: number) => (c.t += ms) };
  return c;
}

describe("health monitor (pure)", () => {
  it("scores each warning sign and maps the score to a level", () => {
    const c = clock();
    const h = new HealthMonitor(c.now);
    expect(h.getStatus()).toMatchObject({ risk: "low", score: 0 });
    h.recordDisconnect(403);
    expect(h.getStatus()).toMatchObject({ risk: "high", score: 40 });
    h.recordDisconnect(401);
    expect(h.getStatus()).toMatchObject({ risk: "critical", score: 100 });

    const t = new HealthMonitor(c.now);
    t.recordReachoutTimelock();
    expect(t.getStatus()).toMatchObject({ risk: "medium", score: 25 });

    const d = new HealthMonitor(c.now);
    d.recordDisconnect(428);
    d.recordDisconnect(428);
    expect(d.getStatus().score).toBe(0);
    d.recordDisconnect(428);
    expect(d.getStatus()).toMatchObject({ risk: "medium", score: 30 });

    const f = new HealthMonitor(c.now);
    for (let i = 0; i < 4; i++) f.recordMessageFailed("x");
    expect(f.getStatus().score).toBe(0);
    f.recordMessageFailed("x");
    expect(f.getStatus()).toMatchObject({ risk: "medium", score: 20 });

    expect([riskLevel(14), riskLevel(15), riskLevel(39), riskLevel(40), riskLevel(79), riskLevel(80)]).toEqual(["low", "medium", "medium", "high", "high", "critical"]);
  });

  it("decays 2 points a minute after a 401 or 403, 5 a minute otherwise", () => {
    const c = clock();
    const severe = new HealthMonitor(c.now);
    severe.recordDisconnect(403); // 40
    c.advance(5 * MIN);
    expect(severe.getStatus().score).toBe(30);
    c.advance(15 * MIN);
    expect(severe.getStatus()).toMatchObject({ score: 0, risk: "low" });

    const c2 = clock();
    const normal = new HealthMonitor(c2.now);
    normal.recordReachoutTimelock(); // 25
    c2.advance(2 * MIN);
    expect(normal.getStatus().score).toBe(15);
    c2.advance(3 * MIN);
    expect(normal.getStatus().score).toBe(0);
  });

  it("forgets events after an hour", () => {
    const c = clock();
    const h = new HealthMonitor(c.now);
    for (let i = 0; i < 3; i++) h.recordDisconnect(500);
    c.advance(61 * MIN);
    expect(h.getStatus().reasons).toEqual(["No warning signs"]);
  });
});

describe("protection: levels and their actions", () => {
  it("medium doubles every gap", async () => {
    const t = setup();
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "1", applicationId: null });
    t.repo.enqueue({ kind: "summary", toJid: "b@s.whatsapp.net", body: "2", applicationId: null });
    t.advance(20 * MIN);
    t.protection.onReachoutLock({ active: true, endsAt: new Date(t.clock.now.getTime() + MIN) }); // +25: medium
    expect(t.protection.status().risk).toBe("medium");
    expect(t.protection.gapMultiplier()).toBe(2);
    expect(await t.outbox.step()).toBe("sent");
    // The next reply waits the warm gap (12 minutes at random 0.5), doubled: 24 minutes.
    expect(t.repo.getMeta(NEXT_WARM_KEY)).toBe(new Date(t.clock.now.getTime() + 24 * MIN).toISOString());
  });

  it("high pauses all sending and alerts; Resume works only below 40", async () => {
    const t = setup();
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "1", applicationId: null });
    t.advance(20 * MIN);
    t.protection.onDisconnected(403); // 40: high
    expect(t.protection.pausedReason()).toContain("high");
    expect(t.alerts.some((a) => a.includes("sending paused, ban risk high"))).toBe(true);
    expect(await t.outbox.step()).toBe("paused");
    expect(t.wa.sent).toEqual([]);
    expect(t.protection.resume()).toMatchObject({ ok: false });
    t.advance(1 * MIN); // 38: below 40, still paused until someone resumes
    expect(t.protection.pausedReason()).toBeDefined();
    expect(await t.outbox.step()).toBe("paused");
    expect(t.protection.resume()).toEqual({ ok: true });
    expect(t.alerts.at(-1)).toContain("sending resumed");
    expect(t.alerts.at(-1)).toContain("Nothing goes out for");
    // After a pause, nothing goes out right away: first the wait after a connect (20 to 60 minutes).
    const resumedAt = t.clock.now.getTime();
    expect(await t.outbox.step()).toBe("held");
    await t.flush();
    expect(t.wa.sent.length).toBe(1);
    expect(t.clock.now.getTime()).toBeGreaterThanOrEqual(resumedAt + 20 * MIN);
  });

  it("critical pauses with the 24 to 48 hours advice", () => {
    const t = setup();
    t.protection.onDisconnected(401);
    t.protection.onDisconnected(403);
    expect(t.protection.status().risk).toBe("critical");
    expect(t.alerts.some((a) => a.includes("Stop for 24 to 48 hours before reconnecting"))).toBe(true);
  });

  it("alerts when the level changes, also on the way down", () => {
    const t = setup();
    t.protection.onReachoutLock({ active: true });
    expect(t.alerts.some((a) => a.includes("ban risk is now medium"))).toBe(true);
    t.advance(10 * MIN);
    t.protection.evaluate();
    expect(t.alerts.at(-1)).toContain("ban risk is now low");
  });

  it("remembers a pause across a restart", () => {
    const t = setup();
    t.protection.onDisconnected(403);
    const again = new Protection({ repo: t.repo, logger: t.logger });
    expect(again.pausedReason()).toBeDefined();
    expect(again.status().score).toBe(40);
  });

  it("the Status page shows the score, level and reasons; Resume is for the user only", async () => {
    const t = setup();
    t.protection.onDisconnected(403);
    const user = await (await t.web().request("/status")).text();
    expect(user).toContain("<strong>High</strong> (score 40 of 100)");
    expect(user).toContain("&quot;forbidden&quot; (403) error in the last hour");
    expect(user).toContain('<button type="button" disabled>Resume sending</button>');
    expect((await t.web().request("/status/resume", { method: "POST", headers: SAME })).status).toBe(409);
    t.advance(1 * MIN);
    const later = await (await t.web().request("/status")).text();
    expect(later).toContain('<form method="post" action="/status/resume"><button type="submit">Resume sending</button></form>');
    const agentPage = await (await t.web("agent").request("/status")).text();
    expect(agentPage).not.toContain("Resume sending</button></form>");
    expect((await t.web("agent").request("/status/resume", { method: "POST", headers: SAME })).status).toBe(403);
    const res = await t.web().request("/status/resume", { method: "POST", headers: SAME });
    expect(res.status).toBe(303);
    expect(t.protection.pausedReason()).toBeUndefined();
  });
});

describe("reach-out lock (463)", () => {
  it("pauses cold messages only; replies still go; resumes 10 minutes after the lock ends", async () => {
    const t = setup();
  t.settings.setTiming({ ...t.settings.timing(), openerDelayMin: { min: 1, max: 1 } }); // the opener a minute after the request
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    t.repo.enqueue({ kind: "message", toJid: "2@lid", body: "a reply", applicationId: null });
    const endsAt = new Date(t.clock.now.getTime() + 30 * MIN);
    t.protection.onReachoutLock({ active: true, endsAt });
    expect(t.alerts.some((a) => a.includes("blocked messages to new contacts"))).toBe(true);
    t.advance(20 * MIN);
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent.map((m) => m.text)).toEqual(["a reply"]);
    expect(await t.outbox.step()).toBe("waiting"); // the intro waits
    expect(t.outbox.nextDueAt()?.getTime()).toBe(endsAt.getTime() + 10 * MIN);
    const status = await (await t.web().request("/status")).text();
    expect(status).toContain("New contacts blocked until 10 Dec 2026, 12:40");
    t.setNow(new Date(endsAt.getTime() + 10 * MIN).toISOString());
    // The lock is over: the first cold message goes 10 minutes to 3 hours later, never right away (95 minutes at random 0.5).
    expect(await t.outbox.step()).toBe("waiting");
    expect(t.outbox.nextDueAt()?.getTime()).toBe(endsAt.getTime() + 10 * MIN + 95 * MIN);
    t.advance(95 * MIN);
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent[1]?.to).toBe("1@lid");
  });

  it("a lift from WhatsApp resumes cold messages 10 minutes later", () => {
    const c = clock();
    const g = new TimelockGuard(c.now);
    expect(g.onTimelockUpdate({ isActive: true, endsAt: c.t + 60 * MIN })).toBe("locked");
    c.advance(5 * MIN);
    expect(g.onTimelockUpdate({ isActive: false })).toBe("lifted");
    expect(g.coldBlockedUntil()).toBe(c.t + 10 * MIN);
    c.advance(10 * MIN);
    expect(g.coldBlockedUntil()).toBeUndefined();
    // A 463 without an end time: assume 60 seconds.
    expect(g.record463()).toBe("locked");
    expect(g.coldBlockedUntil()).toBe(c.t + MIN + 10 * MIN);
  });
});

describe("after a reconnect", () => {
  it("nothing goes out for 15 minutes, replies included; then slowly", async () => {
    const t = setup();
    t.protection.onConnected();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    t.repo.enqueue({ kind: "message", toJid: "2@lid", body: "a reply", applicationId: null });
    expect(await t.outbox.step()).toBe("held");
    t.advance(14 * MIN);
    expect(await t.outbox.step()).toBe("held");
    t.advance(MIN);
    // The hold is over: the reply 3 to 20 minutes later (12 at random 0.5), the intro within 3 hours.
    expect(await t.outbox.step()).toBe("waiting");
    t.advance(12 * MIN);
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent.map((m) => m.to)).toEqual(["2@lid"]);
    await t.flush();
    expect(t.wa.sent.map((m) => m.to)).toEqual(["2@lid", "1@lid"]);
  });
});

describe("typing and read receipts", () => {
  it("shows typing for about 30 ms a character (2 to 12 s) before every message", async () => {
    expect([typingMs("hi"), typingMs("x".repeat(200)), typingMs("x".repeat(1000))]).toEqual([2_000, 6_000, 12_000]);
    const t = setup();
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "x".repeat(200), applicationId: null });
    t.advance(20 * MIN);
    await t.outbox.step();
    expect(t.wa.typing).toEqual([
      { to: "a@s.whatsapp.net", on: true },
      { to: "a@s.whatsapp.net", on: false },
    ]);
    expect(t.sleeps).toEqual([6_000]);
  });

  it("marks an applicant's message read after a bell-curve delay, never instantly", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.bot.handleText({ fromJid: "1@lid", text: "Name: Sample", ref: { id: "m1" } });
    expect(t.wa.reads).toEqual([]);
    expect(t.scheduled.map((s) => s.ms)).toEqual([30_000]); // centred on 30 s
    await t.runScheduled();
    expect(t.wa.reads).toEqual([{ id: "m1" }]);
    // Someone without an application: nothing is marked read.
    await t.bot.handleText({ fromJid: "9@lid", text: "hello", ref: { id: "m2" } });
    expect(t.scheduled).toEqual([]);
  });

  it("doesn't read messages in the quiet hours: a random while after they end, so the night's messages aren't all read in one minute", async () => {
    const t = setup({ start: "2026-12-10T21:00:00.000Z" }); // 00:00 in Qatar
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.bot.handleText({ fromJid: "1@lid", text: "hi", ref: { id: "m1" } });
    // 08:00, plus the "after the quiet hours" wait (5 to 180 minutes; the middle with this test's random), plus 30 s.
    expect(t.scheduled[0]?.ms).toBe(8 * 60 * MIN + 93 * MIN + 30_000);
  });

  it("marks nothing read while sending is held", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.bot.handleText({ fromJid: "1@lid", text: "hi", ref: { id: "m1" } });
    t.protection.setSending(false);
    await t.runScheduled();
    expect(t.scheduled).toHaveLength(0);
    expect(t.wa.reads).toEqual([]);
  });
});

describe("group operations: 3 per 10 minutes, 30 to 120 seconds apart", () => {
  it("the limit (pure)", () => {
    const now = 1_000_000_000;
    expect(groupOpWaitUntil(now, [])).toBeUndefined();
    expect(groupOpWaitUntil(now, [], now + 30_000)).toBe(now + 30_000);
    expect(groupOpWaitUntil(now, [now - 9 * MIN, now - 5 * MIN, now - MIN])).toBe(now + MIN);
    expect(groupOpWaitUntil(now, [now - 11 * MIN, now - 5 * MIN, now - MIN])).toBeUndefined();
    expect(classifyGroupOpError("rate-overlimit")).toBe("rate-overlimit");
    expect(classifyGroupOpError("account_reachout_restricted")).toBe("account_reachout_restricted");
    expect(classifyGroupOpError("item-not-found")).toBeUndefined();
  });

  /** Move the clock to when the waiting approvals and rejections are due (after the random wait). */
  const toDue = (t: ReturnType<typeof setup>) => {
    const at = t.repo.pendingGroupOps()[0]?.notBefore;
    if (at) t.setNow(at);
  };

  async function reviewing(n: number) {
    const t = setup();
    for (let i = 1; i <= n; i++) {
      t.wa.pending.push({ jid: `${i}@lid` });
      await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: `${i}@lid`, action: "created" });
      await t.bot.handleText({ fromJid: `${i}@lid`, text: "Name: Sample Applicant\nAndrew ID: nosuchid9\nGraduation year: 2028" });
    }
    t.advance(10 * MIN);
    await t.bot.processQuiet();
    return t;
  }

  it("extra approvals wait in a queue, shown on Status, and run when allowed", async () => {
    const t = await reviewing(4);
    const results = [];
    for (let id = 1; id <= 4; id++) results.push(await t.bot.decide(id, "approve", "APPROVED", { actor: "user", action: "approved" }));
    // None is instant: all four wait a random time after the decision.
    for (const r of results) expect(r).toMatchObject({ ok: true, queued: expect.any(String) });
    expect(t.wa.updates).toHaveLength(0);
    expect(t.repo.getApplication(2)!.state).toBe("NEEDS_REVIEW");
    const status = await (await t.web().request("/status")).text();
    expect(status).toContain("<dt>Approvals and rejections waiting</dt><dd>4");
    const page = await (await t.web().request("/applications/2")).text();
    expect(page).toContain("Waiting in the WhatsApp queue: approve at about");
    expect(page).not.toContain('value="approve">Approve</button>');
    toDue(t); // at random 0.5 all four are due at the same time
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(await t.bot.processGroupOps()).toBe("waiting"); // 30 to 120 s apart
    t.advance(75_000); // the gap at random 0.5
    expect(await t.bot.processGroupOps()).toBe("ran");
    t.advance(75_000);
    expect(await t.bot.processGroupOps()).toBe("ran");
    // Three ran within 10 minutes: the fourth waits for the window.
    t.advance(75_000);
    expect(await t.bot.processGroupOps()).toBe("waiting");
    t.advance(10 * MIN);
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(t.repo.listApplications().map((a) => a.state)).toEqual(["APPROVED", "APPROVED", "APPROVED", "APPROVED"]);
    expect(t.repo.pendingGroupOps()).toEqual([]);
    const history = await (await t.web().request("/applications/4")).text();
    expect(history).toContain("Approval waiting in the WhatsApp queue");
    expect(history).toContain("Approved by User");
  });

  it("a second action on a queued application is refused", async () => {
    const t = await reviewing(2);
    await t.bot.decide(1, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t.bot.decide(2, "approve", "APPROVED", { actor: "user", action: "approved" });
    expect(await t.bot.decide(2, "reject", "REJECTED", { actor: "user", action: "rejected" })).toMatchObject({ ok: false, error: expect.stringContaining("already waiting") });
    expect((await t.web().request("/applications/2/confirm?action=reject")).status).toBe(409);
  });

  it("rate-overlimit and account_reachout_restricted are warning signs: wait 10 minutes, don't retry quickly", async () => {
    const t = await reviewing(1);
    t.wa.queuedResults.push({ ok: false, gone: false, error: "rate-overlimit" });
    await t.bot.decide(1, "approve", "APPROVED", { actor: "user", action: "approved" });
    toDue(t);
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(t.repo.pendingGroupOps()[0]?.notBefore).toBe(new Date(t.clock.now.getTime() + 10 * MIN).toISOString());
    expect(t.protection.status()).toMatchObject({ risk: "medium", score: 25 });
    expect(t.protection.status().reasons.join(" ")).toContain("rate-overlimit");
    t.advance(5 * MIN);
    expect(await t.bot.processGroupOps()).toBe("waiting"); // not due yet
    t.advance(5 * MIN);
    t.wa.queuedResults.push({ ok: false, gone: false, error: "account_reachout_restricted" });
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(t.protection.status().newContactsBlockedUntil).toBeDefined();
    expect(t.repo.getApplication(1)!.state).toBe("NEEDS_REVIEW");
    // Two limit warnings within the hour: 25 + 25 = 50, high: everything pauses.
    expect(t.protection.status()).toMatchObject({ risk: "high", score: 50 });
    t.advance(10 * MIN);
    expect(await t.bot.processGroupOps()).toBe("paused");
    expect(t.protection.resume()).toEqual({ ok: true }); // the score decayed below 40
    // Not right away after the pause: the wait after a connect, then a fresh random wait.
    const resumedAt = t.clock.now.getTime();
    expect(await t.bot.processGroupOps()).toBe("waiting");
    await t.runDecisions();
    expect(t.repo.getApplication(1)!.state).toBe("APPROVED");
    expect(t.clock.now.getTime()).toBeGreaterThanOrEqual(resumedAt + 20 * MIN);
  });

  it("blacklist auto-rejects follow the same limit", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "spam");
    t.repo.addBlacklist("phone", "97422222222", "spam");
    for (const [lid, pn] of [["1@lid", "97411111111"], ["2@lid", "97422222222"]] as const) {
      t.wa.pending.push({ jid: lid });
      await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: lid, phoneJid: `${pn}@s.whatsapp.net`, action: "created" });
    }
    expect(t.wa.updates).toHaveLength(0);
    expect(t.repo.pendingGroupOps()).toHaveLength(2);
    toDue(t);
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(await t.bot.processGroupOps()).toBe("waiting");
    t.advance(2 * MIN);
    await t.bot.processGroupOps();
    expect(t.wa.updates.map((u) => [u.requesterJid, u.action])).toEqual([
      ["1@lid", "reject"],
      ["2@lid", "reject"],
    ]);
  });

  it("paused sending holds approvals and rejections too", async () => {
    const t = await reviewing(1);
    t.protection.onDisconnected(403);
    const r = await t.bot.decide(1, "approve", "APPROVED", { actor: "user", action: "approved" });
    expect(r).toMatchObject({ ok: true, queued: expect.any(String) });
    toDue(t);
    expect(await t.bot.processGroupOps()).toBe("paused");
    expect(t.wa.updates).toEqual([]);
  });
});

describe("intro versions", () => {
  it("each applicant gets one of the versions in use, picked at random", async () => {
    const texts = { intro: "A {FORM}", intro2: "B {FORM}", intro3: "" };
    expect([0, 0.49, 0.5, 0.99].map((r) => pickIntro(texts, () => r))).toEqual(["A {FORM}", "A {FORM}", "B {FORM}", "B {FORM}"]);
    expect(pickIntro({ intro: "A", intro2: "", intro3: "" }, () => 0.9)).toBe("A");
    const t = setup();
    t.settings.groups.save(GROUP, { texts: { ...DEFAULT_TEXTS, intro: "One {FORM}", intro2: "Two {FORM}", intro3: "Three {FORM}" } });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.bot.handleText({ fromJid: "1@lid", text: "hi" }); // the intro (with the form) goes once they write
    expect(t.queued().find((m) => m.kind === "form")?.body.startsWith("Two")).toBe(true); // random 0.5 of three versions
  });

  it("versions are optional, at most 3, and each must contain {FORM}", async () => {
    const base = { ...DEFAULT_TEXTS };
    expect(validateTexts({ ...base, intro2: "no form here" })).toMatchObject({ ok: false, error: expect.stringContaining("version 2") });
    expect(validateTexts({ ...base, intro2: "", intro3: "Hi {FORM}" })).toMatchObject({ ok: true });
    const t = setup();
    const page = await (await t.web().request(`/settings/groups/${encodeURIComponent(GROUP)}`)).text();
    expect(page).toContain('id="intro2" name="intro2"');
    expect(page).toContain('id="intro3" name="intro3"');
    expect(page).not.toContain('id="intro4"');
  });
});

describe("copied code stays safe", () => {
  it("src/antiban makes no network calls, uses no eval, and reads no files or environment variables", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "antiban");
    for (const f of readdirSync(dir)) {
      const code = readFileSync(join(dir, f), "utf8");
      for (const bad of ["fetch(", "eval(", "new Function", "node:", "process.", "require(", "import(", "setTimeout", "setInterval", "Date.now"]) {
        expect(code.includes(bad), `${f}: ${bad}`).toBe(false);
      }
      expect(code, f).toContain("baileys-antiban by Kobus Wentzel (MIT");
    }
  });
});
