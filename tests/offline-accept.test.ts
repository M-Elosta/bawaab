// Accepting someone still "Waiting for reply" (their messages came while the bot was
// offline, so the bot never saw them), and picking up messages sent while offline.
import { describe, expect, it } from "vitest";
import { isRecentIncoming, OFFLINE_MESSAGE_MAX_AGE_MS } from "../src/bot/whatsapp.ts";
import { runDailyJob } from "../src/scheduler/daily.ts";
import { GROUP, setup } from "./helpers.ts";

const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const LID = "123456789012345@lid";

async function waiting() {
  const t = setup();
  t.wa.pending.push({ jid: LID });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
  const app = t.repo.listApplications()[0]!;
  expect(app.state).toBe("WAITING_REPLY");
  return { t, id: app.id };
}

describe("approving someone still waiting for a reply", () => {
  it("shows Approve to the user on a waiting applicant", async () => {
    const { t, id } = await waiting();
    const page = await (await t.web("user").request(`/applications/${id}`)).text();
    expect(page).toContain('value="approve"');
  });

  it("doesn't let the AI agent approve someone who hasn't answered", async () => {
    const { t, id } = await waiting();
    const page = await (await t.web("agent").request(`/applications/${id}`)).text();
    expect(page).not.toContain('value="approve"');
    const res = await t.web("agent").request(`/applications/${id}/action`, { method: "POST", headers: SAME, body: "action=approve&note=looks%20fine" });
    expect(res.status).toBe(403);
    expect(t.repo.pendingGroupOpFor(id)).toBeUndefined();
  });

  it("says on the confirm page that they haven't answered yet", async () => {
    const { t, id } = await waiting();
    const page = await (await t.web("user").request(`/applications/${id}/confirm?action=approve`)).text();
    expect(page).toContain("They haven't answered the form here yet");
  });

  it("approves them in WhatsApp and stops asking them for the form", async () => {
    const { t, id } = await waiting();
    const asksBefore = t.queued().filter((m) => ["opener", "form", "intro", "reminder", "reask"].includes(m.kind));
    const res = await t.web("user").request(`/applications/${id}/action`, { method: "POST", headers: SAME, body: "action=approve" });
    expect(res.status).toBe(303);
    // Nothing that asks for the form is left waiting.
    expect(t.queued().filter((m) => ["opener", "form", "intro", "reminder", "reask"].includes(m.kind))).toEqual([]);
    if (asksBefore.length > 0) expect(t.repo.listEvents(id).map((e) => e.action)).toContain("asks_cancelled");
    await t.runDecisions();
    expect(t.repo.getApplication(id)?.state).toBe("APPROVED");
    expect(t.wa.updates).toEqual([{ groupJid: GROUP, requesterJid: LID, action: "approve" }]);
    await t.flush();
    expect(t.wa.sent.map((m) => m.text).join("\n")).not.toMatch(/Andrew ID/i); // no form went out
  });
});

describe("after approving someone still waiting for a reply", () => {
  const approve = async (t: Awaited<ReturnType<typeof waiting>>["t"], id: number) => {
    const res = await t.web("user").request(`/applications/${id}/action`, { method: "POST", headers: SAME, body: "action=approve" });
    expect(res.status).toBe(303);
    expect(t.repo.pendingGroupOpFor(id)).toBeDefined();
  };

  it("a message from them doesn't ask for the form again or move them to review", async () => {
    const { t, id } = await waiting();
    await approve(t, id);
    await t.reply("salam, did you get my message?", LID);
    expect(t.queued().filter((m) => ["form", "intro", "received"].includes(m.kind))).toEqual([]);
    expect(t.repo.getApplication(id)?.state).toBe("WAITING_REPLY");
    expect(t.repo.listMessages(id).map((m) => m.text)).toContain("salam, did you get my message?");
    await t.runDecisions();
    expect(t.repo.getApplication(id)?.state).toBe("APPROVED");
  });

  it("the Waiting for reply tab says you approved them, not that time is up", async () => {
    const { t, id } = await waiting();
    await approve(t, id);
    const page = await (await t.web("user").request("/?tab=waiting")).text();
    expect(page).toContain("Approved by you, waiting its random time, about ");
    expect(page).not.toContain("Time&#39;s up");
  });

  it("someone who wrote just before the approval doesn't get \"received\"", async () => {
    const { t, id } = await waiting();
    await t.bot.handleText({ fromJid: LID, text: "hi" });
    await t.flush(); // the form goes out
    expect(t.repo.getApplication(id)?.introSentAt).toBeTruthy();
    await t.bot.handleText({ fromJid: LID, text: "Name: Sample Person" });
    expect(t.repo.getApplication(id)?.quietUntil).toBeTruthy();
    await approve(t, id);
    t.advance(60 * 60_000);
    await t.bot.processQuiet();
    expect(t.queued().filter((m) => m.kind === "received")).toEqual([]);
    expect(t.repo.getApplication(id)?.state).toBe("WAITING_REPLY");
    expect(t.repo.getApplication(id)?.quietUntil).toBeNull();
  });

  it("the daily job leaves them alone at the deadline", async () => {
    const { t, id } = await waiting();
    await approve(t, id);
    t.advance(5 * 24 * 60 * 60_000);
    await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    expect(t.repo.getApplication(id)?.state).toBe("WAITING_REPLY");
    expect(t.repo.pendingGroupOps().map((o) => o.action)).toEqual(["approve"]);
    await t.runDecisions();
    expect(t.repo.getApplication(id)?.state).toBe("APPROVED");
  });
});

describe("messages sent while the bot was offline", () => {
  const now = Date.parse("2026-12-16T12:00:00Z");
  it("handles recent ones", () => {
    expect(isRecentIncoming(now / 1000 - 3600, now)).toBe(true);
    expect(isRecentIncoming({ valueOf: () => now / 1000 - 86_400 }, now)).toBe(true); // a Long
    expect(isRecentIncoming(undefined, now)).toBe(true);
  });

  it("skips ones older than two weeks", () => {
    expect(isRecentIncoming((now - OFFLINE_MESSAGE_MAX_AGE_MS - 60_000) / 1000, now)).toBe(false);
  });

  it("a late-delivered message moves a waiting applicant on like any other", async () => {
    const { t, id } = await waiting();
    await t.reply("Ahmed Ali, aali, 2027", LID);
    expect(t.repo.listMessages(id).filter((m) => m.direction === "in")).toHaveLength(1);
  });
});

describe("nothing goes out right after linking", () => {
  it("sends nothing in the first 20 minutes after a restart, a new link and a connect, whatever arrives", async () => {
    const t = setup();
    t.protection.onStart();
    t.protection.onNewLink();
    t.protection.onConnected();
    // A request and a message from before, picked up on connect, plus a new message.
    t.wa.pending.push({ jid: LID });
    await t.bot.reconcile();
    await t.bot.handleText({ fromJid: LID, text: "Hi, I want to join", id: "OFF1" });
    await t.bot.handleText({ fromJid: "999999999999999@lid", text: "hello?", id: "OFF2" });
    t.protection.startSending(); // even if Start sending is pressed at once
    for (let minute = 0; minute < 20; minute++) {
      await t.outbox.step();
      await t.bot.processGroupOps();
      await t.bot.processQuiet();
      t.advance(60_000);
    }
    expect(t.wa.sent).toEqual([]);
    expect(t.wa.updates).toEqual([]);
  });
});
