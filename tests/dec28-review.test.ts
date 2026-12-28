// Fixes from the 28 Dec review: going offline and coming back, and a few holes.
import { describe, expect, it } from "vitest";
import { maskJids } from "../src/logger.ts";
import { RECONNECT_HOLD_MS } from "../src/antiban/reconnect.ts";
import { GROUP, setup } from "./helpers.ts";

const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const MIN = 60_000;

describe("a short blip offline gets a short wait, not the full one", () => {
  it("offline under 2 minutes: a tenth of the wait; longer: the full wait", () => {
    const t = setup();
    t.protection.onDisconnected(428, "connected");
    t.advance(30_000);
    t.protection.onConnected();
    expect(t.protection.allBlockedUntil()!.getTime() - t.clock.now.getTime()).toBe(RECONNECT_HOLD_MS * 0.1);
    t.advance(RECONNECT_HOLD_MS);
    t.protection.onDisconnected(428, "connected");
    t.advance(5 * MIN);
    t.protection.onConnected();
    expect(t.protection.allBlockedUntil()!.getTime() - t.clock.now.getTime()).toBe(RECONNECT_HOLD_MS);
  });

  it("the first connect after a start always gets the full wait", () => {
    const t = setup();
    t.protection.onConnected();
    expect(t.protection.allBlockedUntil()!.getTime() - t.clock.now.getTime()).toBe(RECONNECT_HOLD_MS);
  });
});

describe("linking again is not a warning sign", () => {
  it("515 (restart after scanning) and an unscanned QR timing out don't raise the ban risk; a real drop does", () => {
    const t = setup();
    const score = () => t.protection.status().score;
    const start = score();
    for (let i = 0; i < 5; i++) {
      t.protection.onDisconnected(515, "connected");
      t.protection.onDisconnected(408, "waiting_for_link");
    }
    expect(score()).toBe(start);
    for (let i = 0; i < 5; i++) t.protection.onDisconnected(428, "connected");
    expect(score()).toBeGreaterThan(start);
  });

  it("Start sending right after a logout says plainly that the ban-risk pause still holds", async () => {
    const t = setup();
    t.protection.onDisconnected(401, "connected");
    expect(t.protection.status().pausedAt).toBeDefined();
    t.protection.onNewLink();
    const r = t.protection.startSending();
    expect(r.stillPaused).toBe(true);
    expect(t.alerts.at(-1)).toContain("stays paused because of the ban risk");
    const page = await (await t.web().request("/status?done=started_paused")).text();
    expect(page).toContain("sending stays paused because of the ban risk");
  });
});

describe("catching up after a reconnect", () => {
  it("a blacklisted request waiting for its reject isn't picked up again as new", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "spam");
    const person = { jid: "1@lid", altJid: "97411111111@s.whatsapp.net" };
    t.wa.pending.push(person);
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: person.jid, phoneJid: person.altJid, action: "created" });
    expect(t.repo.listApplications(undefined, -1)).toHaveLength(1);
    // Reconnects (and the daily job) while the reject waits its random time.
    await t.bot.reconcile();
    await t.bot.reconcile();
    expect(t.repo.listApplications(undefined, -1)).toHaveLength(1);
    expect(t.repo.pendingGroupOps()).toHaveLength(1);
  });

  it("our approval that reached WhatsApp just before a drop is finished as ours, not as an admin's", async () => {
    const t = setup();
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.flush();
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027", "1@lid");
    await t.bot.decide(1, "approve", "APPROVED", { actor: "user", action: "approved", message: "Welcome" });
    // WhatsApp let them in, but the answer was lost when the connection dropped.
    t.wa.pending = [];
    t.wa.members.push({ jid: "1@lid" });
    await t.bot.reconcile();
    const app = t.repo.getApplication(1)!;
    expect(app.state).toBe("APPROVED");
    expect(app.decidedBy).toBe("user");
    expect(t.repo.pendingGroupOps()).toHaveLength(0);
    expect(t.queued().some((m) => m.kind === "approved" && m.body === "Welcome")).toBe(true);
  });
});

describe("the AI agent can't hide a blacklisted ID by editing it", () => {
  it("an approval is turned into a reject if the ID was blacklisted before the edit", async () => {
    const t = setup();
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.flush();
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027", "1@lid");
    expect(t.repo.getApplication(1)!.state).toBe("NEEDS_REVIEW");
    t.repo.addBlacklist("andrew_id", "aali", "fake");
    const agent = t.web("agent");
    const edit = await agent.request("/applications/1/fields", { method: "POST", headers: SAME, body: "f_name=Ahmed%20Ali&f_andrew_id=other1&f_grad_year=2027" });
    expect(edit.status).toBe(303);
    expect(t.repo.getApplication(1)!.andrewId).toBe("other1");
    await agent.request("/applications/1/action", { method: "POST", headers: SAME, body: "action=approve&note=checked" });
    await t.runDecisions();
    expect(t.repo.getApplication(1)!.state).toBe("REJECTED");
    expect(t.wa.members).toHaveLength(0);
  });
});

describe("logs", () => {
  it("mask people's WhatsApp IDs, also in lines Baileys writes, and leave group IDs", () => {
    expect(maskJids('{"from":"97412345678@s.whatsapp.net","jid":"123456789012345:12@lid","group":"120363000000000000@g.us"}')).toBe(
      '{"from":"974******78@s.whatsapp.net","jid":"123**********45:12@lid","group":"120363000000000000@g.us"}',
    );
  });
});

describe("failed sends", () => {
  it("wait before the next try", async () => {
    const t = setup();
    t.repo.enqueue({ kind: "alert", toJid: "97499999999@s.whatsapp.net", body: "x", applicationId: null });
    t.wa.failSends = 1;
    const before = t.clock.now.getTime();
    await t.flush();
    expect(t.wa.sent).toHaveLength(1);
    // The retry came at least 10 minutes after the failure, not on the next round.
    expect(t.clock.now.getTime() - before).toBeGreaterThanOrEqual(10 * MIN);
  });
});
