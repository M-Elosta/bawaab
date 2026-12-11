import { describe, expect, it } from "vitest";
import { GROUP, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";
const GOOD = "Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027";

async function waiting(t = setup()) {
  t.wa.pending.push({ jid: LID, altJid: PN });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
  await t.flush(); // intro sent
  t.wa.sent = [];
  return { t, app: t.repo.listApplications()[0]! };
}

describe("replies", () => {
  it("a correct reply moves to NEEDS_REVIEW and 'received' is sent back", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: GOOD });
    expect(t.repo.getApplication(app.id)).toMatchObject({
      state: "NEEDS_REVIEW",
      name: "Ahmed Ali",
      andrewId: "aali",
      gradYear: 2027,
      rawReply: GOOD,
      repliedAt: "2026-12-10T09:00:00.000Z",
    });
    await t.flush();
    expect(t.wa.sent).toEqual([{ to: LID, text: "Thank you, we received your details. We'll review your request soon." }]);
  });

  it("matches a reply that comes from the phone JID instead of the LID", async () => {
    const t = setup();
    t.wa.phones.set(LID, "97411111111");
    await waiting(t);
    await t.bot.handleText({ fromJid: PN, text: GOOD });
    expect(t.repo.listApplications()[0]?.state).toBe("NEEDS_REVIEW");
  });

  it("matches through remoteJidAlt and learns the phone number", async () => {
    const { t, app } = await waiting();
    expect(app.phone).toBeNull();
    await t.bot.handleText({ fromJid: LID, altJid: PN, text: GOOD });
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "NEEDS_REVIEW", phone: "97411111111" });
  });

  it("a broken reply gets a re-ask naming only the missing fields", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: "Name: Ahmed Ali\nAndrew: 12345" });
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "WAITING_REPLY", reaskCount: 1, name: "Ahmed Ali" });
    await t.flush();
    expect(t.wa.sent[0]?.text).toContain("Sorry, I couldn't read your Andrew ID and graduation year.");
  });

  it("keeps good fields from an earlier reply", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: "Name: Ahmed Ali" });
    await t.bot.handleText({ fromJid: LID, text: "Andrew ID: aali\nYear: 27" });
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "NEEDS_REVIEW", name: "Ahmed Ali", andrewId: "aali", gradYear: 2027 });
  });

  it("after 2 re-asks, moves to NEEDS_REVIEW anyway with the raw reply", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: "hello?" });
    await t.bot.handleText({ fromJid: LID, text: "what do you need" });
    await t.bot.handleText({ fromJid: LID, text: "I am Ahmed from CMU" });
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "NEEDS_REVIEW", reaskCount: 2, rawReply: "I am Ahmed from CMU" });
    const kinds = [];
    for (let m = t.repo.nextUnsent(5); m; m = t.repo.nextUnsent(5)) {
      kinds.push(m.kind);
      t.repo.markSent(m.id);
    }
    expect(kinds).toEqual(["reask", "reask", "received"]);
  });

  it("caps the stored reply at 1000 characters", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: `${GOOD}\n${"z".repeat(2000)}` });
    expect(t.repo.getApplication(app.id)?.rawReply).toHaveLength(1000);
  });

  it("a blacklisted Andrew ID goes straight to REJECTED, no message", async () => {
    const { t, app } = await waiting();
    t.repo.addBlacklist("andrew_id", "aali", "removed before");
    await t.bot.handleText({ fromJid: LID, text: GOOD });
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "REJECTED", decidedBy: "bot", andrewId: "aali" });
    expect(t.wa.updates.at(-1)).toMatchObject({ action: "reject" });
    await t.flush();
    expect(t.wa.sent).toHaveLength(0);
  });

  it("ignores people with no open application", async () => {
    const t = setup();
    await t.bot.handleText({ fromJid: "999@lid", text: GOOD });
    expect(t.repo.listApplications()).toHaveLength(0);
    expect(t.repo.nextUnsent(5)).toBeUndefined();
  });

  it("ignores messages after the reply was accepted", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: GOOD });
    await t.bot.handleText({ fromJid: LID, text: "Name: Someone Else\nAndrew ID: other\nGraduation year: 2028" });
    expect(t.repo.getApplication(app.id)?.name).toBe("Ahmed Ali");
  });

  it("ignores the bot's own number", async () => {
    const { t, app } = await waiting();
    t.wa.own = [LID];
    await t.bot.handleText({ fromJid: LID, text: GOOD });
    expect(t.repo.getApplication(app.id)?.state).toBe("WAITING_REPLY");
  });
});
