import { describe, expect, it } from "vitest";
import { GROUP, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";
const GOOD = "Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027";
const MIN = 60_000;

async function waiting(t = setup()) {
  t.wa.pending.push({ jid: LID, altJid: PN });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
  await t.flush(); // intro sent
  t.wa.sent = [];
  return { t, app: t.repo.listApplications()[0]! };
}

/** They wrote once ("hi") and the intro with the form went out: now any answer counts. */
async function inFormPhase(t = setup()) {
  const r = await waiting(t);
  await t.bot.handleText({ fromJid: LID, text: "hi" });
  await t.flush(); // the intro with the form, as a reply
  t.wa.sent = [];
  return r;
}

describe("freeform replies", () => {
  it("waits for a quiet period after the first message, then moves to review and says 'received'", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: GOOD });
    // Random quiet period: 0.5 between 2 and 4 minutes = 3 minutes.
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "WAITING_REPLY", quietUntil: new Date(t.clock.now.getTime() + 3 * MIN).toISOString() });
    t.advance(3 * MIN - 1000);
    expect(await t.bot.processQuiet()).toBe(0);
    t.advance(2000);
    expect(await t.bot.processQuiet()).toBe(1);
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "NEEDS_REVIEW", name: "Ahmed Ali", andrewId: "aali", gradYear: 2027, quietUntil: null });
    expect(t.repo.getApplication(app.id)?.answers).toEqual({ name: "Ahmed Ali", andrew_id: "aali", grad_year: 2027 });
    await t.flush();
    expect(t.wa.sent).toEqual([{ to: LID, text: "Thank you, we received your details. We'll review your request soon." }]);
  });

  it("restarts the quiet period with each new message", async () => {
    const { t, app } = await inFormPhase();
    await t.bot.handleText({ fromJid: LID, text: "one sec" });
    t.advance(2 * MIN);
    await t.bot.handleText({ fromJid: LID, text: "on a call" });
    t.advance(2 * MIN);
    expect(await t.bot.processQuiet()).toBe(0); // 4 minutes after the first, only 2 after the second
    t.advance(2 * MIN);
    expect(await t.bot.processQuiet()).toBe(1);
    expect(t.repo.getApplication(app.id)?.state).toBe("NEEDS_REVIEW");
  });

  it("chit-chat first, real answer later: all saved, fields read from the whole conversation (the real-phone case)", async () => {
    const { t, app } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: "Wait give me a bit" });
    await t.bot.handleText({ fromJid: LID, text: "I'm on a phone call" });
    await t.reply(GOOD);
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "NEEDS_REVIEW", andrewId: "aali" });
    const thread = t.repo.listMessages(app.id);
    expect(thread.filter((m) => m.direction === "in").map((m) => m.text)).toEqual(["Wait give me a bit", "I'm on a phone call", GOOD]);
    expect(thread[0]).toMatchObject({ direction: "out" }); // the intro
  });

  it("an answer to the form without the labels still moves to review, with empty fields, and never re-asks", async () => {
    const { t, app } = await inFormPhase();
    await t.reply("Hi, I'm Ahmed, a junior in CS");
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "NEEDS_REVIEW", name: null, andrewId: null, gradYear: null, answers: {} });
    await t.flush();
    expect(t.wa.sent.map((m) => m.text)).toEqual(["Thank you, we received your details. We'll review your request soon."]);
  });

  it("later answers in the conversation replace earlier ones", async () => {
    const { t, app } = await inFormPhase();
    await t.bot.handleText({ fromJid: LID, text: "Andrew ID: wrongid" });
    await t.reply("sorry, typo\nAndrew ID: aali");
    expect(t.repo.getApplication(app.id)?.andrewId).toBe("aali");
  });

  it("keeps saving messages after review and fills only empty fields", async () => {
    const { t, app } = await inFormPhase();
    await t.reply("Name: Ahmed Ali");
    await t.bot.handleText({ fromJid: LID, text: "Name: Someone Else\nAndrew ID: aali\nGraduation year: 2027" });
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "NEEDS_REVIEW", name: "Ahmed Ali", andrewId: "aali", gradYear: 2027 });
    expect(t.repo.listMessages(app.id).filter((m) => m.direction === "in")).toHaveLength(3); // "hi", then two answers
    expect(t.repo.listEvents(app.id).at(-1)).toMatchObject({ action: "fields_filled" });
    expect(t.repo.listEvents(app.id).at(-1)?.detail).not.toContain("aali");
  });

  it("matches a message from the phone JID instead of the LID, and learns the phone", async () => {
    const t = setup();
    await waiting(t);
    await t.reply(GOOD, LID, PN);
    expect(t.repo.listApplications()[0]).toMatchObject({ state: "NEEDS_REVIEW", phone: "97411111111" });
  });

  it("never stores a student ID number, anywhere in the message", async () => {
    const { t, app } = await waiting();
    await t.reply("Name: Ahmed Ali\nID: 1002475325\nmy number is 55512345, student no. ١٠٠٢٤٧٥٣٢٥");
    const stored = t.repo.listMessages(app.id).find((m) => m.direction === "in")!.text;
    expect(stored).not.toMatch(/\d{6,}/);
    expect(stored).toContain("ID: [number removed]");
    expect(t.repo.getApplication(app.id)?.andrewId).toBeNull();
  });

  it("caps each stored message at 1000 characters", async () => {
    const { t, app } = await waiting();
    await t.reply(`${GOOD}\n${"z".repeat(2000)}`);
    expect(t.repo.listMessages(app.id).find((m) => m.direction === "in")?.text).toHaveLength(1000);
  });

  it("a blacklisted Andrew ID goes straight to REJECTED, no message", async () => {
    const { t, app } = await waiting();
    t.repo.addBlacklist("andrew_id", "aali", "removed before");
    await t.reply(GOOD);
    await t.runDecisions();
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "REJECTED", decidedBy: "bot" });
    expect(t.wa.updates.at(-1)).toMatchObject({ action: "reject" });
    await t.flush();
    expect(t.wa.sent).toHaveLength(0);
  });

  it("saves nothing for people without an open application (other chats are never stored)", async () => {
    const t = setup();
    await t.bot.handleText({ fromJid: "999@lid", text: "hello, personal chat" });
    expect(t.repo.db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
    // After a decision the application is closed: later messages are not stored either.
    const { t: t2, app } = await waiting();
    await t2.reply(GOOD);
    await t2.bot.decide(app.id, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t2.runDecisions();
    const before = t2.repo.listMessages(app.id).length;
    await t2.bot.handleText({ fromJid: LID, text: "thanks!" });
    expect(t2.repo.listMessages(app.id)).toHaveLength(before);
  });

  it("ignores the bot's own number", async () => {
    const { t, app } = await waiting();
    t.wa.own = [LID];
    await t.reply(GOOD);
    expect(t.repo.getApplication(app.id)?.state).toBe("WAITING_REPLY");
    expect(t.repo.listMessages(app.id).filter((m) => m.direction === "in")).toHaveLength(0);
  });

  it("saves the bot's own messages to the conversation once sent", async () => {
    const { t, app } = await waiting();
    await t.reply(GOOD);
    await t.flush();
    expect(t.repo.listMessages(app.id).map((m) => m.direction)).toEqual(["out", "in", "out"]);
  });
});
