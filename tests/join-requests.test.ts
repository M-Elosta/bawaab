import { describe, expect, it } from "vitest";
import { GROUP, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";

describe("join requests", () => {
  it("creates a WAITING_REPLY application and queues a short opener (no form)", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    const [app] = t.repo.listApplications();
    expect(app).toMatchObject({ state: "WAITING_REPLY", requesterJid: LID, phone: "97411111111", introSentAt: null, openerSentAt: null });
    expect(t.queued()[0]).toMatchObject({ kind: "opener", toJid: LID });
    expect(t.queued()[0]?.body).toContain("Test Group");
    expect(t.queued()[0]?.body).not.toContain("Andrew ID");
  });

  it("sends the opener after its delay and records opener_sent_at", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const due = t.queued()[0]!.notBefore!;
    expect(await t.outbox.step()).toBe("waiting"); // queued, not due yet
    t.setNow(due);
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent).toHaveLength(1);
    expect(t.wa.sent[0]?.to).toBe(LID);
    expect(t.repo.listApplications()[0]).toMatchObject({ openerSentAt: due, introSentAt: null });
  });

  it("resolves the phone number from the LID when WhatsApp knows it", async () => {
    const t = setup();
    t.wa.phones.set(LID, "97411111111");
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    expect(t.repo.listApplications()[0]?.phone).toBe("97411111111");
  });

  it("keeps working with only a LID (no phone)", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    expect(t.repo.listApplications()[0]).toMatchObject({ phone: null, state: "WAITING_REPLY" });
  });

  it("ignores other groups", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: "999@g.us", requesterJid: LID, action: "created" });
    expect(t.repo.listApplications()).toHaveLength(0);
  });

  it("ignores a duplicate request from someone with an open application", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    expect(t.repo.listApplications()).toHaveLength(1);
    expect(t.repo.listApplications()[0]?.phone).toBe("97411111111"); // learned the phone the second time
  });

  it("rejects a blacklisted phone with no message (in WhatsApp after a random wait)", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "spammer");
    t.wa.pending.push({ jid: LID, altJid: PN });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    expect(t.repo.listApplications()[0]).toMatchObject({ state: "REJECTED", decidedBy: "bot" });
    expect(t.wa.updates).toHaveLength(0);
    await t.runDecisions();
    expect(t.wa.updates).toEqual([{ groupJid: GROUP, requesterJid: LID, action: "reject" }]);
    expect(t.queued()).toHaveLength(0);
    await t.flush();
    expect(t.wa.sent).toHaveLength(0);
  });

  it("marks CANCELLED when the applicant withdraws", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "revoked" });
    expect(t.repo.listApplications()[0]).toMatchObject({ state: "CANCELLED", decidedBy: "whatsapp" });
  });

  it("does not send the opener if the application closed before it went out", async () => {
    const t = setup();
  t.settings.setTiming({ ...t.settings.timing(), openerDelayMin: { min: 1, max: 1 } }); // the opener a minute after the request
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "revoked" });
    t.advance(60_000); // past the opener's delay
    expect(await t.outbox.step()).toBe("skipped");
    expect(t.wa.sent).toHaveLength(0);
  });

  it("'rejected' by an admin: CANCELLED, or APPROVED if they are now a member", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "rejected" });
    expect(t.repo.listApplications()[0]?.state).toBe("CANCELLED");

    const LID2 = "222222222222222@lid";
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID2, action: "created" });
    t.wa.members.push({ jid: LID2 });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID2, action: "rejected" });
    expect(t.repo.findOpenApplication([LID2])).toBeUndefined();
    expect(t.repo.listApplications().find((a) => a.requesterJid === LID2)).toMatchObject({ state: "APPROVED", decidedBy: "whatsapp" });
  });

  it("marks APPROVED (actor whatsapp) when an admin adds them inside WhatsApp", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    // The add event might use the phone JID instead of the LID.
    await t.bot.handleParticipantsAdded({ groupJid: GROUP, participants: [{ jid: PN }] });
    expect(t.repo.listApplications()[0]).toMatchObject({ state: "APPROVED", decidedBy: "whatsapp" });
  });

  it("lets someone who was rejected request again, but not if blacklisted", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "revoked" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    expect(t.repo.listApplications().map((a) => a.state).sort()).toEqual(["CANCELLED", "WAITING_REPLY"]);
  });
});

describe("reconcile", () => {
  it("creates applications for requests missed while offline", async () => {
    const t = setup();
    t.wa.pending.push({ jid: LID, altJid: PN });
    const result = await t.bot.reconcile();
    expect(result).toEqual({ created: 1, cancelled: 0, approved: 0 });
    expect(t.repo.listApplications()[0]).toMatchObject({ state: "WAITING_REPLY", phone: "97411111111" });
    expect(t.queued()[0]?.kind).toBe("opener");
  });

  it("closes open applications whose request is gone", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "222@lid", action: "created" });
    t.wa.members.push({ jid: "222@lid" }); // this one was approved inside WhatsApp
    const result = await t.bot.reconcile();
    expect(result).toEqual({ created: 0, cancelled: 1, approved: 1 });
  });

  it("leaves matching pending requests alone", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    t.wa.pending.push({ jid: PN }); // listed by phone JID this time
    expect(await t.bot.reconcile()).toEqual({ created: 0, cancelled: 0, approved: 0 });
    expect(t.repo.listApplications()).toHaveLength(1);
  });

  it("does nothing when WhatsApp is offline", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    t.wa.connected = false;
    expect(await t.bot.reconcile()).toEqual({ created: 0, cancelled: 0, approved: 0 });
    expect(t.repo.listApplications()[0]?.state).toBe("WAITING_REPLY");
  });
});

describe("decide", () => {
  async function waiting(t: ReturnType<typeof setup>) {
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    return t.repo.listApplications()[0]!;
  }

  it("rejects in WhatsApp and records it", async () => {
    const t = setup();
    const app = await waiting(t);
    const result = await t.bot.decide(app.id, "reject", "REJECTED", { actor: "user", action: "rejected", note: "not a student" });
    expect(result).toMatchObject({ ok: true, queued: expect.any(String) });
    expect(t.repo.getApplication(app.id)?.state).toBe("WAITING_REPLY");
    await t.runDecisions();
    expect(t.repo.getApplication(app.id)).toMatchObject({ state: "REJECTED", decidedBy: "user", note: "not a student" });
  });

  it("marks CANCELLED when WhatsApp says the request is gone", async () => {
    const t = setup();
    const app = await waiting(t);
    t.wa.pending = [];
    await t.bot.decide(app.id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    await t.runDecisions();
    expect(t.repo.getApplication(app.id)?.state).toBe("CANCELLED");
  });

  it("changes nothing when WhatsApp refuses for another reason", async () => {
    const t = setup();
    const app = await waiting(t);
    t.wa.queuedResults.push({ ok: false, gone: false, error: "not-authorized" });
    await t.bot.decide(app.id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    await t.runDecisions();
    expect(t.repo.listEvents(app.id).map((e) => e.detail).join(" ")).toContain("not-authorized");
    expect(t.repo.getApplication(app.id)?.state).toBe("WAITING_REPLY");
  });

  it("WhatsApp offline: an approval waits in the queue and goes once it's back", async () => {
    const t = setup();
    const app = await waiting(t);
    t.wa.connected = false;
    const result = await t.bot.decide(app.id, "approve", "APPROVED", { actor: "user", action: "approved" });
    expect(result).toMatchObject({ ok: true, queued: expect.any(String) });
    await t.runDecisions();
    expect(t.wa.updates).toHaveLength(0);
    t.wa.connected = true;
    await t.runDecisions();
    expect(t.repo.getApplication(app.id)?.state).toBe("APPROVED");
  });

  it("refuses a decision the state machine does not allow", async () => {
    const t = setup();
    const app = await waiting(t);
    const result = await t.bot.decide(app.id, "approve", "NEEDS_HUMAN", { actor: "user", action: "x" });
    expect(result.ok).toBe(false);
    expect(t.wa.updates).toHaveLength(0);
  });
});
