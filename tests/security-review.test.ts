// Fixes from the December 2026 code review: a later blacklist stops a waiting
// approval, strangers' text isn't stored while replies are off, the replies switch
// can't handle kept messages twice, stored messages are capped, the daily job sees
// every waiting application, and a password change signs everyone out.
import { describe, expect, it } from "vitest";
import { MAX_STORED_MESSAGES, NUDGE_TEXT } from "../src/bot/handlers.ts";
import { passwordFingerprint } from "../src/web/auth.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const LID = "111111111111111@lid";

async function inReview(t: ReturnType<typeof setup>) {
  t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
  t.wa.pending.push({ jid: LID });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
  await t.reply("Name: Sample Applicant\nAndrew ID: sapplic\nGraduation year: 2028", LID);
  const app = t.repo.listApplications()[0]!;
  expect(app.state).toBe("NEEDS_REVIEW");
  expect(app.andrewId).toBe("sapplic");
  return app;
}

describe("a waiting approval and the blacklist", () => {
  it("someone blacklisted after the approval was decided is rejected, not let in", async () => {
    const t = setup();
    const app = await inReview(t);
    expect((await t.bot.decide(app.id, "approve", "APPROVED", { actor: "user", action: "approved" })).ok).toBe(true);
    t.repo.addBlacklist("andrew_id", "sapplic", "spam");
    await t.runDecisions();
    expect(t.wa.updates).toEqual([{ groupJid: GROUP, requesterJid: LID, action: "reject" }]);
    expect(t.repo.getApplication(app.id)!.state).toBe("REJECTED");
    expect(t.repo.listBlacklist()[0]!.hits).toBe(1);
  });

  it("an approval with nobody blacklisted still goes through", async () => {
    const t = setup();
    const app = await inReview(t);
    await t.bot.decide(app.id, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t.runDecisions();
    expect(t.wa.updates).toEqual([{ groupJid: GROUP, requesterJid: LID, action: "approve" }]);
    expect(t.repo.getApplication(app.id)!.state).toBe("APPROVED");
  });
});

describe("replies switched off", () => {
  it("keeps that a stranger wrote, never what they wrote, and still asks for the join request later", async () => {
    const t = setup();
    t.settings.setReceiving(false);
    await t.bot.handleText({ fromJid: "222222222222222@lid", text: "my secret address is somewhere" });
    const held = t.repo.listHeldIncoming();
    expect(held).toHaveLength(1);
    expect(held[0]!.payload).not.toContain("secret");
    await t.bot.setReceiving(true);
    expect(t.queued().map((q) => q.body)).toEqual([NUDGE_TEXT]);
  });

  it("two quick presses of 'on' handle the kept messages once", async () => {
    const t = setup();
    t.settings.setReceiving(false);
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const [a, b] = await Promise.all([t.bot.setReceiving(true), t.bot.setReceiving(true)]);
    expect(a.handled + b.handled).toBe(1);
    expect(t.repo.listApplications()).toHaveLength(1);
  });
});

describe("limits", () => {
  it(`keeps at most ${MAX_STORED_MESSAGES} of one applicant's messages`, async () => {
    const t = setup();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const id = t.repo.listApplications()[0]!.id;
    for (let i = 0; i < MAX_STORED_MESSAGES + 5; i++) await t.bot.handleText({ fromJid: LID, text: `hello ${i}`, id: `m${i}` });
    expect(t.repo.countMessages(id, "in")).toBe(MAX_STORED_MESSAGES);
  });

  it("the daily job can see more than 500 waiting applications", () => {
    const t = setup();
    for (let i = 0; i < 501; i++) {
      t.repo.createApplication({ groupJid: GROUP, requesterJid: `${i}@lid`, phone: null, state: "WAITING_REPLY", actor: "bot", detail: "test" });
      t.advance(1000);
    }
    expect(t.repo.listApplications("WAITING_REPLY")).toHaveLength(500);
    expect(t.repo.listApplications("WAITING_REPLY", -1)).toHaveLength(501);
  });
});

describe("dashboard sessions", () => {
  it("a changed password, or a removed AI agent login, signs everyone out", () => {
    const t = setup();
    const before = passwordFingerprint({ USER_PASSWORD_HASH: "a", AGENT_PASSWORD_HASH: "b" });
    t.repo.resetSessionsIfPasswordsChanged(before);
    t.repo.createSession("token-1", "agent", new Date(t.clock.now.getTime() + 24 * HOUR).toISOString());
    // Same passwords: nothing happens.
    expect(t.repo.resetSessionsIfPasswordsChanged(before)).toBe(false);
    expect(t.repo.findSession("token-1")).toBe("agent");
    // Agent login removed from .env: the agent's old session ends.
    expect(t.repo.resetSessionsIfPasswordsChanged(passwordFingerprint({ USER_PASSWORD_HASH: "a" }))).toBe(true);
    expect(t.repo.findSession("token-1")).toBeUndefined();
  });
});
