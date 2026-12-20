// The features together, from a fresh link to an approval, the way it runs for real:
// link (sending waits for Start sending), Start sending (then the wait after it),
// a join request, the opener, their reply, the form, their answers, "received",
// your approval (never instant), WhatsApp approving them, and the approved message.
// Every message goes out outside the quiet hours (23:00 to 08:00 in Qatar).
import { describe, expect, it } from "vitest";
import { inQuietHours } from "../src/core/sending.ts";
import { GROUP, setup } from "./helpers.ts";

const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const LID = "123456789012345@lid";
const MIN = 60_000;

function recorded(t: ReturnType<typeof setup>) {
  const times: Date[] = [];
  const send = t.wa.sendText.bind(t.wa);
  t.wa.sendText = async (to: string, text: string) => {
    await send(to, text);
    times.push(new Date(t.clock.now));
  };
  return times;
}

describe("end to end", () => {
  it("link, Start sending, join request, opener, reply, form, answers, received, approval", async () => {
    // 20:30 in Qatar: late enough that some of this runs into the quiet hours.
    const t = setup({ start: "2026-12-10T17:30:00.000Z" });
    const times = recorded(t);
    const quiet = t.settings.timing().quietHours;
    const g = t.settings.groups.get(GROUP)!;
    t.settings.groups.save(GROUP, { texts: { ...g.texts, approved: { on: true, text: "Welcome to {GROUP_NAME}" } } });

    // A fresh link: nothing goes out until Start sending.
    t.protection.onNewLink();
    t.protection.onConnected();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const id = t.repo.listApplications()[0]!.id;
    expect(await t.outbox.step()).toBe("paused");
    expect((await t.web("user").request("/status/start", { method: "POST", headers: SAME })).status).toBe(303);
    const started = t.clock.now.getTime();

    // The opener: not right away, and never in the quiet hours.
    await t.flush();
    expect(t.wa.sent).toHaveLength(1);
    expect(times[0]!.getTime()).toBeGreaterThanOrEqual(started + 20 * MIN);
    expect(t.repo.getApplication(id)?.openerSentAt).toBeTruthy();

    // They answer the opener: the form goes as a reply.
    await t.bot.handleText({ fromJid: LID, text: "wa alaikum assalam, yes" });
    await t.flush();
    expect(t.wa.sent).toHaveLength(2);
    expect(t.wa.sent[1]!.text).toContain("ID (the part of your email before the @)");
    expect(t.repo.getApplication(id)?.introSentAt).toBeTruthy();

    // They fill it in: after the quiet period, Needs review and "received".
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027", LID);
    expect(t.repo.getApplication(id)).toMatchObject({ state: "NEEDS_REVIEW", name: "Ahmed Ali", andrewId: "aali" });
    await t.flush();
    expect(t.wa.sent).toHaveLength(3);

    // You approve: it waits its random time, then WhatsApp approves and the message goes.
    const res = await t.web("user").request(`/applications/${id}/action`, { method: "POST", headers: SAME, body: "action=approve" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toContain("done=queued");
    expect(await t.bot.processGroupOps()).toBe("waiting");
    expect(t.repo.getApplication(id)?.state).toBe("NEEDS_REVIEW");
    await t.runDecisions();
    expect(t.repo.getApplication(id)?.state).toBe("APPROVED");
    expect(t.wa.updates).toEqual([{ groupJid: GROUP, requesterJid: LID, action: "approve" }]);
    await t.flush();
    expect(t.wa.sent.at(-1)!.text).toBe("Welcome to Test Group");

    // Nothing ever went out in the quiet hours.
    for (const at of times) expect(inQuietHours(at, t.config.TZ, quiet), at.toISOString()).toBe(false);
    // The history tells the whole story.
    const actions = t.repo.listEvents(id).map((e) => e.action);
    for (const a of ["opener_queued", "reply_received", "form_queued", "replied", "group_op_queued", "approved"]) expect(actions, a).toContain(a);
  });

  it("Send messages off holds everything, approvals too; on again waits before anything goes", async () => {
    const t = setup();
    const times = recorded(t);
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const id = t.repo.listApplications()[0]!.id;
    await t.flush();
    await t.bot.handleText({ fromJid: LID, text: "hi" });
    await t.flush();
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027", LID);
    await t.flush();
    const before = t.wa.sent.length;

    await t.web("user").request("/status/sending", { method: "POST", headers: SAME, body: "on=0" });
    await t.web("user").request(`/applications/${id}/action`, { method: "POST", headers: SAME, body: "action=approve" });
    t.advance(6 * 60 * MIN);
    expect(await t.bot.processGroupOps()).not.toBe("ran");
    expect(await t.outbox.step()).not.toBe("sent");
    expect(t.wa.updates).toEqual([]);
    expect(t.wa.sent).toHaveLength(before);

    await t.web("user").request("/status/sending", { method: "POST", headers: SAME, body: "on=1" });
    const on = t.clock.now.getTime();
    expect(await t.bot.processGroupOps()).not.toBe("ran");
    await t.runDecisions();
    expect(t.repo.getApplication(id)?.state).toBe("APPROVED");
    expect(t.clock.now.getTime()).toBeGreaterThanOrEqual(on + 20 * MIN);
    for (const at of times.slice(before)) expect(at.getTime()).toBeGreaterThanOrEqual(on + 20 * MIN);
  });

  it("Reply to messages off keeps what arrives and handles it when switched back on", async () => {
    const t = setup();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const id = t.repo.listApplications()[0]!.id;
    await t.flush();
    await t.web("user").request("/status/receiving", { method: "POST", headers: SAME, body: "on=0" });
    await t.bot.handleText({ fromJid: LID, text: "hi" });
    expect(t.repo.listMessages(id).filter((m) => m.direction === "in")).toEqual([]);
    expect(t.queued().filter((m) => m.kind === "form")).toEqual([]);
    await t.web("user").request("/status/receiving", { method: "POST", headers: SAME, body: "on=1" });
    expect(t.repo.listMessages(id).filter((m) => m.direction === "in").map((m) => m.text)).toEqual(["hi"]);
    expect(t.queued().filter((m) => m.kind === "form")).toHaveLength(1);
  });
});
