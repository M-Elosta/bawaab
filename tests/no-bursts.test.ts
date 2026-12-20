// Part 1, no bursts: the start gate after a new link or logout, the 15-minute
// hold after every connect or restart (replies included), cancelled intros at
// start, fresh delays, and spreading out whatever waited when a pause ends.
import { describe, expect, it } from "vitest";
import { NEXT_COLD_KEY } from "../src/bot/outbox.ts";
import { GROUP, setup } from "./helpers.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const qatar = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+03:00`);

/** When each sent message went out, oldest first. */
function sentTimes(t: ReturnType<typeof setup>): number[] {
  return (t.repo.db.prepare("SELECT sent_at FROM outbox WHERE sent_at IS NOT NULL ORDER BY sent_at").all() as { sent_at: string }[]).map((r) =>
    new Date(r.sent_at).getTime(),
  );
}

/** What a restart does before connecting (src/index.ts). */
function restart(t: ReturnType<typeof setup>) {
  t.protection.onStart();
  t.bot.cancelQueuedColdOnStart();
}

describe("the 15 Dec scenario", () => {
  it("4 queued intros and 2 waiting replies, then a new link: nothing before Start; then 15 minutes of nothing; replies spread; intros cancelled", async () => {
    const t = setup({ start: qatar("2026-12-15", "03:00").toISOString() });
    // 4 join requests with intros queued (the old flow, from before this version), and 2 replies waiting since hours ago.
    for (let i = 1; i <= 4; i++) {
      const app = t.repo.createApplication({ groupJid: GROUP, requesterJid: `${i}@lid`, state: "WAITING_REPLY", actor: "bot" });
      t.repo.enqueue({ kind: "intro", toJid: app.requesterJid, body: "the long intro with the form", applicationId: app.id });
    }
    t.repo.enqueue({ kind: "message", toJid: "5@lid", body: "reply one", applicationId: null });
    t.repo.enqueue({ kind: "message", toJid: "6@lid", body: "reply two", applicationId: null });
    // 03:00 logout (WhatsApp says 401), later the program restarts and a phone is linked again.
    t.protection.onDisconnected(401);
    t.setNow(qatar("2026-12-15", "10:00").toISOString());
    restart(t);
    t.protection.onNewLink();
    t.protection.onConnected();
    // The intros are cancelled; their applications move into the new flow: a short opener each, later.
    expect(t.queued().map((m) => m.kind)).toEqual(["message", "message", "opener", "opener", "opener", "opener"]);
    const intros = t.repo.db.prepare("SELECT kind, cancelled_at, sent_at FROM outbox WHERE kind = 'intro'").all() as { cancelled_at: string | null; sent_at: string | null }[];
    expect(intros).toHaveLength(4);
    for (const i of intros) expect(i).toMatchObject({ cancelled_at: qatar("2026-12-15", "10:00").toISOString(), sent_at: null });

    // Nothing goes out before "Start sending", however long we wait.
    for (let h = 0; h < 5; h++) {
      expect(await t.outbox.step()).toBe("paused");
      t.advance(HOUR);
    }
    expect(t.wa.sent).toEqual([]);
    const status = await (await t.web().request("/status")).text();
    expect(status).toContain("Sending paused until you press Start sending.");
    expect(status).toContain("Waiting messages (6): about when each would go out");
    expect(status).toContain('<form method="post" action="/status/start"><button type="submit" class="primary">Start sending</button>');
    expect(await (await t.web("agent").request("/status")).text()).not.toContain('action="/status/start"');
    expect((await t.web("agent").request("/status/start", { method: "POST", headers: SAME })).status).toBe(403);

    // Start sending: nothing for 15 minutes, replies included.
    const start = t.clock.now.getTime();
    expect((await t.web().request("/status/start", { method: "POST", headers: SAME })).status).toBe(303);
    for (const m of [0, 7, 14]) {
      t.setNow(new Date(start + m * MIN).toISOString());
      expect(await t.outbox.step()).toBe("held");
    }
    await t.flush();
    const sent = t.repo.db.prepare("SELECT COALESCE(purpose, kind) AS kind, sent_at FROM outbox WHERE sent_at IS NOT NULL ORDER BY sent_at").all() as { kind: string; sent_at: string }[];
    const at = (r: { sent_at: string }) => new Date(r.sent_at).getTime();
    const replies = sent.filter((r) => r.kind === "message");
    expect(t.wa.sent.slice(0, 2).map((m) => m.text)).toEqual(["reply one", "reply two"]);
    expect(at(replies[0]!) - start).toBeGreaterThanOrEqual(15 * MIN + 3 * MIN);
    expect(at(replies[1]!) - at(replies[0]!)).toBeGreaterThanOrEqual(3 * MIN);
    expect(at(replies[1]!) - at(replies[0]!)).toBeLessThanOrEqual(20 * MIN);
    // The openers follow, never together: at least an hour apart.
    const openers = sent.filter((r) => r.kind === "opener");
    for (let i = 1; i < openers.length; i++) expect(at(openers[i]!) - at(openers[i - 1]!)).toBeGreaterThanOrEqual(HOUR);
    // The long intros were never sent; their history says they were cancelled.
    expect(t.wa.sent.some((m) => m.text === "the long intro with the form")).toBe(false);
    const page = await (await t.web().request("/applications/1")).text();
    expect(page).toContain("Intro cancelled: the bot restarted");
  });
});

describe("a normal restart", () => {
  it("nothing for 15 minutes, replies included; then one by one", async () => {
    const t = setup();
    for (const to of ["a@s.whatsapp.net", "b@s.whatsapp.net"]) t.repo.enqueue({ kind: "message", toJid: to, body: to, applicationId: null });
    t.advance(30 * MIN); // the replies are due
    restart(t);
    const start = t.clock.now.getTime();
    expect(await t.outbox.step()).toBe("held");
    t.advance(14 * MIN);
    expect(await t.outbox.step()).toBe("held");
    await t.flush();
    const times = sentTimes(t);
    expect(times).toHaveLength(2);
    expect(times[0]! - start).toBeGreaterThanOrEqual(15 * MIN);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(3 * MIN);
  });

  it("approvals and rejections wait for the hold and the gate too", async () => {
    const t = setup();
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.reply("Name: Sample Applicant", "1@lid");
    const id = t.repo.listApplications()[0]!.id;
    restart(t);
    // This test is about the hold: the decision itself waits only a minute.
    t.settings.setTiming({ ...t.settings.timing(), decisionDelayMin: { min: 1, max: 1 } });
    const r = await t.bot.decide(id, "approve", "APPROVED", { actor: "user", action: "approved" });
    expect(r).toMatchObject({ ok: true, queued: expect.any(String) });
    expect(t.wa.updates).toEqual([]);
    t.advance(10 * MIN);
    expect(await t.bot.processGroupOps()).toBe("waiting");
    t.protection.onNewLink();
    t.advance(10 * MIN);
    expect(await t.bot.processGroupOps()).toBe("paused");
    t.protection.startSending();
    t.advance(16 * MIN);
    // The hold is over, but it still doesn't go right away: a fresh random wait (95 minutes at random 0.5).
    expect(await t.bot.processGroupOps()).toBe("waiting");
    t.advance(94 * MIN);
    expect(await t.bot.processGroupOps()).toBe("waiting");
    t.advance(1 * MIN);
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(t.repo.getApplication(id)!.state).toBe("APPROVED");
  });
});

describe("no bursts when a pause ends", () => {
  /** Five cold messages, waiting. */
  function fiveCold(t: ReturnType<typeof setup>) {
    for (let i = 1; i <= 5; i++) t.repo.enqueue({ kind: "intro", toJid: `${i}@lid`, body: `hello ${i}`, applicationId: null });
  }

  function expectSpread(t: ReturnType<typeof setup>, from: number) {
    const times = sentTimes(t);
    expect(times).toHaveLength(5);
    // The first within 3 hours of the end of the pause (not at once), then at least an hour apart.
    expect(times[0]! - from).toBeGreaterThan(0);
    expect(times[0]! - from).toBeLessThanOrEqual(3 * HOUR);
    for (let i = 1; i < 5; i++) expect(times[i]! - times[i - 1]!, `gap ${i}`).toBeGreaterThanOrEqual(HOUR);
  }

  it("quiet hours end", async () => {
    const t = setup({ start: qatar("2026-12-10", "23:30").toISOString() });
    fiveCold(t);
    expect(await t.outbox.step()).toBe("quiet");
    // Long days: quiet hours off after the first morning so all five can go (they're 1 to 3 hours apart).
    t.setNow(qatar("2026-12-11", "08:00").toISOString());
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    await t.flush();
    expectSpread(t, qatar("2026-12-11", "08:00").getTime());
  });

  it("a ban-risk pause ends (Resume sending)", async () => {
    const t = setup();
    fiveCold(t);
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    t.protection.onDisconnected(403);
    expect(await t.outbox.step()).toBe("paused");
    t.advance(HOUR);
    expect(t.protection.resume()).toEqual({ ok: true });
    const from = t.clock.now.getTime();
    await t.flush();
    expectSpread(t, from);
  });

  it("a reach-out lock ends", async () => {
    const t = setup();
    fiveCold(t);
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    const endsAt = t.clock.now.getTime() + 30 * MIN;
    t.protection.onReachoutLock({ active: true, endsAt: new Date(endsAt) });
    expect(await t.outbox.step()).toBe("waiting");
    await t.flush();
    expectSpread(t, endsAt + 10 * MIN);
  });

  it("the hold after a reconnect ends", async () => {
    const t = setup();
    fiveCold(t);
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    t.protection.onConnected();
    expect(await t.outbox.step()).toBe("held");
    const from = t.clock.now.getTime() + 15 * MIN;
    await t.flush();
    expectSpread(t, from);
  });

  it("waiting replies are spread 3 to 20 minutes apart", async () => {
    const t = setup({ start: qatar("2026-12-10", "23:30").toISOString() });
    for (let i = 1; i <= 5; i++) t.repo.enqueue({ kind: "message", toJid: `${i}@lid`, body: `reply ${i}`, applicationId: null });
    await t.outbox.step();
    t.setNow(qatar("2026-12-11", "08:00").toISOString());
    await t.flush();
    const times = sentTimes(t);
    expect(times).toHaveLength(5);
    expect(times[0]! - qatar("2026-12-11", "08:00").getTime()).toBeGreaterThanOrEqual(3 * MIN);
    for (let i = 1; i < 5; i++) {
      expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(3 * MIN);
      expect(times[i]! - times[i - 1]!).toBeLessThanOrEqual(20 * MIN);
    }
  });
});

describe("messages waiting over an hour", () => {
  it("get a fresh delay instead of going out right away", async () => {
    const t = setup();
    t.repo.enqueue({ kind: "message", toJid: "1@lid", body: "late", applicationId: null, notBefore: new Date(t.clock.now.getTime() - 2 * HOUR).toISOString() });
    t.repo.enqueue({ kind: "intro", toJid: "2@lid", body: "late too", applicationId: null, notBefore: new Date(t.clock.now.getTime() - 3 * HOUR).toISOString() });
    expect(await t.outbox.step()).toBe("waiting");
    expect(t.wa.sent).toEqual([]);
    const rows = t.repo.db.prepare("SELECT kind, not_before FROM outbox ORDER BY id").all() as { kind: string; not_before: string }[];
    const now = t.clock.now.getTime();
    // A reply: 3 to 20 minutes from now (12 at random 0.5). A cold message: 10 minutes to 3 hours (95 minutes), never right away.
    expect(rows).toEqual([
      { kind: "message", not_before: new Date(now + 12 * MIN).toISOString() },
      { kind: "intro", not_before: new Date(now + 95 * MIN).toISOString() },
    ]);
  });

  it("but not just because they waited for their own gap", async () => {
    const t = setup();
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    t.repo.enqueue({ kind: "intro", toJid: "1@lid", body: "one", applicationId: null });
    t.repo.enqueue({ kind: "intro", toJid: "2@lid", body: "two", applicationId: null });
    expect(await t.outbox.step()).toBe("sent");
    const gapEnds = new Date(t.repo.getMeta(NEXT_COLD_KEY)!).getTime(); // 2 hours later
    t.setNow(new Date(gapEnds).toISOString());
    expect(await t.outbox.step()).toBe("sent"); // waited two hours for its gap: still goes
  });
});
