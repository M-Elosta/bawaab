// Part 2, human first contact: the applicant first, a short opener as backup,
// the form only after a reply, one nudge for messages without a join request.
import { describe, expect, it } from "vitest";
import { runDailyJob } from "../src/scheduler/daily.ts";
import { NUDGE_TEXT } from "../src/bot/handlers.ts";
import { DEFAULT_TEXTS, joinText, parseOpeners, pickOpener, validateTexts } from "../src/core/texts.ts";
import { GROUP, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";
const GOOD = "Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };

const kinds = (t: ReturnType<typeof setup>) => t.queued().map((m) => m.kind);

describe("the applicant first, the bot as backup", () => {
  it("an applicant who writes before the opener is due gets the form, and no opener", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    expect(kinds(t)).toEqual(["opener"]);
    await t.bot.handleText({ fromJid: LID, text: "Assalamu alaikum, I requested to join Test Group" });
    expect(kinds(t)).toEqual(["form"]);
    expect(t.queued()[0]?.body).toContain("Name:\nAndrew ID (the part before @andrew.cmu.edu):\nGraduation year:");
    await t.flush();
    expect(t.wa.sent.map((m) => m.text)).toHaveLength(1); // only the form, never the opener
    const id = t.repo.listApplications()[0]!.id;
    const page = await (await t.web().request(`/applications/${id}`)).text();
    expect(page).toContain("Opener cancelled: they wrote first");
  });

  it("matches by phone number too", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    await t.bot.handleText({ fromJid: PN, text: "hi, about my request" });
    expect(kinds(t)).toEqual(["form"]);
  });

  it("first message already has every answer: no form, straight to review after the quiet period", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.reply(GOOD);
    expect(t.repo.listApplications()[0]).toMatchObject({ state: "NEEDS_REVIEW", andrewId: "aali" });
    expect(kinds(t)).toEqual(["received"]);
  });

  it("the form only after a reply to the opener; then their answer moves them to review", async () => {
    const t = setup();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.flush();
    expect(t.wa.sent).toHaveLength(1);
    expect(t.wa.sent[0]?.text).not.toContain("Andrew ID"); // the opener has no form
    expect(t.repo.listApplications()[0]!.openerSentAt).not.toBeNull();
    await t.reply("yes sure"); // answers the opener
    expect(t.repo.listApplications()[0]!.state).toBe("WAITING_REPLY"); // not yet: they haven't answered the form
    await t.flush();
    expect(t.wa.sent[1]?.text).toContain("Andrew ID (the part before @andrew.cmu.edu):");
    await t.reply("Ahmed Ali, aali, class of 2027");
    expect(t.repo.listApplications()[0]!.state).toBe("NEEDS_REVIEW");
  });

  it("someone who wrote and never answered the form: a person decides at the deadline", async () => {
    const t = setup();
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleText({ fromJid: LID, text: "hi" });
    await t.flush(); // the form goes
    const app = () => t.repo.listApplications()[0]!;
    t.setNow(new Date(new Date(app().introSentAt!).getTime() + 73 * HOUR).toISOString());
    await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(app().state).toBe("NEEDS_REVIEW");
    expect(t.wa.updates).toEqual([]); // not rejected
  });
});

describe("messages without a join request", () => {
  it("one reply, once, asking for the join request", async () => {
    const t = setup();
    await t.bot.handleText({ fromJid: LID, altJid: PN, text: "hello?" });
    expect(t.queued()).toMatchObject([{ kind: "nudge", toJid: LID, body: NUDGE_TEXT }]);
    expect(NUDGE_TEXT).toBe("Thanks for your message. Please send your join request to the group, then I'll reply here with a few questions.");
    await t.bot.handleText({ fromJid: LID, text: "are you there?" });
    expect(t.queued()).toHaveLength(1);
    // Nothing they wrote is stored: there's no application.
    expect(t.repo.db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 0 });
  });

  it("a join request from them within 7 days counts as warm: the form, no opener", async () => {
    const t = setup();
    await t.bot.handleText({ fromJid: LID, altJid: PN, text: "hello?" });
    t.advance(6 * DAY);
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    expect(kinds(t)).toEqual(["nudge", "form"]);
    expect(t.repo.listApplications()[0]!.repliedAt).not.toBeNull();
  });

  it("after 7 days it's a stranger again: an opener", async () => {
    const t = setup();
    await t.bot.handleText({ fromJid: LID, text: "hello?" });
    t.advance(8 * DAY);
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    expect(kinds(t)).toEqual(["nudge", "opener"]);
  });

  it("never to the admin or to people who are already members", async () => {
    const t = setup();
    await t.bot.handleText({ fromJid: "97499999999@s.whatsapp.net", text: "admin here" });
    const app = t.repo.createApplication({ groupJid: GROUP, requesterJid: "5@lid", state: "WAITING_REPLY", actor: "bot" });
    t.repo.transition(app.id, "APPROVED", { actor: "user", action: "approved" });
    await t.bot.handleText({ fromJid: "5@lid", text: "thanks for adding me" });
    expect(t.queued()).toEqual([]);
  });
});

describe("openers", () => {
  it("three short defaults, no form", () => {
    expect(DEFAULT_TEXTS.openers).toEqual([
      "Assalamu alaikum, saw your request to join {GROUP_NAME}",
      "Salam, got your request for {GROUP_NAME}, do you have a minute for a couple of quick questions?",
      "Assalamu alaikum 👋 this is the {GROUP_NAME} admin, about your join request",
    ]);
  });

  it("one at random, never the same twice in a row", async () => {
    expect(pickOpener(["a", "b", "c"], "b", () => 0.5)).toBe("c");
    expect(pickOpener(["a"], "a", () => 0.5)).toBe("a");
    const t = setup();
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const { Bot } = await import("../src/bot/handlers.ts");
    const bot = new Bot({ repo: t.repo, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger, random, protection: t.protection });
    for (let i = 0; i < 20; i++) await bot.handleJoinRequest({ groupJid: GROUP, requesterJid: `${i}@lid`, action: "created" });
    const openers = t.queued().map((m) => m.body);
    expect(new Set(openers).size).toBeGreaterThan(1);
    for (let i = 1; i < openers.length; i++) expect(openers[i], `opener ${i}`).not.toBe(openers[i - 1]);
    for (const o of openers) expect(o).toContain("Test Group");
  });

  it("each group writes its own (up to 8, short) on the group page", async () => {
    expect(parseOpeners("one\r\n\n two \nthree")).toEqual(["one", "two", "three"]);
    expect(validateTexts({ ...DEFAULT_TEXTS, openers: [] })).toMatchObject({ ok: false, error: "Write at least one opener." });
    expect(validateTexts({ ...DEFAULT_TEXTS, openers: Array.from({ length: 9 }, (_, i) => `o${i}`) })).toMatchObject({ ok: false });
    expect(validateTexts({ ...DEFAULT_TEXTS, openers: ["x".repeat(301)] })).toMatchObject({ ok: false });
    const t = setup();
    const page = await (await t.web().request(`/settings/groups/${encodeURIComponent(GROUP)}`)).text();
    expect(page).toContain('<textarea id="openers" name="openers"');
    expect(page).toContain("Assalamu alaikum, saw your request to join {GROUP_NAME}\nSalam");
    const body = new URLSearchParams({ name: "Test Group", intro: "Hi {FORM}", received: "Got it", openers: "Hello about {GROUP_NAME}\nHi there", reminder: "r", alsoReceived: "a", approved: "y", rejected: "n", expired: "e" });
    expect((await t.web().request(`/settings/groups/${encodeURIComponent(GROUP)}`, { method: "POST", headers: SAME, body: body.toString() })).status).toBe(303);
    expect(t.settings.groups.get(GROUP)!.texts.openers).toEqual(["Hello about {GROUP_NAME}", "Hi there"]);
  });
});

describe("the text for the group link and description", () => {
  it("names the bot's number and a wa.me link with a message ready", async () => {
    expect(joinText("97400000000", "Test Group")).toBe(
      "To join: send a join request, then message +97400000000 (https://wa.me/97400000000?text=Assalamu%20alaikum%2C%20I%20requested%20to%20join%20Test%20Group)",
    );
    const t = setup();
    const page = await (await t.web().request(`/settings/groups/${encodeURIComponent(GROUP)}`)).text();
    expect(page).toContain('<textarea id="join-text" readonly rows="3" dir="auto">To join: send a join request, then message +97400000000 (https://wa.me/97400000000?text=Assalamu%20alaikum');
    t.wa.own = [];
    expect(await (await t.web().request(`/settings/groups/${encodeURIComponent(GROUP)}`)).text()).toContain("Link WhatsApp first");
  });
});

describe("a restart moves old intros into the new flow", () => {
  it("someone who already wrote gets the form; someone who didn't gets an opener", async () => {
    const t = setup();
    const quiet = t.repo.createApplication({ groupJid: GROUP, requesterJid: "1@lid", state: "WAITING_REPLY", actor: "bot" });
    const wrote = t.repo.createApplication({ groupJid: GROUP, requesterJid: "2@lid", state: "WAITING_REPLY", actor: "bot" });
    t.repo.updateApplication(wrote.id, { repliedAt: t.clock.now.toISOString() });
    for (const a of [quiet, wrote]) t.repo.enqueue({ kind: "intro", toJid: a.requesterJid, body: "old intro", applicationId: a.id });
    expect(t.bot.cancelQueuedColdOnStart()).toBe(2);
    expect(t.queued().map((m) => [m.kind, m.toJid])).toEqual([
      ["opener", "1@lid"],
      ["form", "2@lid"],
    ]);
  });
});
