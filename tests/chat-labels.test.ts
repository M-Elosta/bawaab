// WhatsApp Business chat labels: each applicant's chat carries one of Waiting,
// Accepted, Rejected or Blacklisted, and the label moves with their status.
import { describe, expect, it } from "vitest";
import { ChatLabeler, LABEL_GIVE_UP_AFTER, LABEL_RETRY_MS } from "../src/bot/labels.ts";
import { chatLabelFor, FIRST_BOT_LABEL_ID, nextLabelId, noteLabelEdit, parseLabelBook } from "../src/core/labels.ts";
import { migrate } from "../src/db/connection.ts";
import { GROUP, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";

function withLabeler(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup(opts);
  const labeler = new ChatLabeler({ repo: t.repo, wa: t.wa, logger: t.logger, protection: t.protection, gapMs: () => 0 });
  /** Run the labeler until it has nothing left to do (as its 15-second timer would). */
  const label = async () => {
    for (let i = 0; i < 50; i++) {
      const r = await labeler.process();
      if (r !== "labeled" && r !== "skipped") return r;
    }
    throw new Error("labeler never finished");
  };
  const request = async (jid = LID, phoneJid: string | undefined = PN) => {
    t.wa.pending.push({ jid, altJid: phoneJid });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: jid, phoneJid, action: "created" });
    return t.repo.listApplications().find((a) => a.requesterJid === jid)!;
  };
  return { ...t, labeler, label, request };
}

describe("which label a status gets", () => {
  it("maps every state", () => {
    expect(chatLabelFor("WAITING_REPLY", [])).toBe("waiting");
    expect(chatLabelFor("NEEDS_REVIEW", [])).toBe("waiting");
    expect(chatLabelFor("NEEDS_HUMAN", [])).toBe("waiting");
    expect(chatLabelFor("APPROVED", ["approved_in_whatsapp"])).toBe("accepted");
    expect(chatLabelFor("REJECTED", [])).toBe("rejected");
    expect(chatLabelFor("REJECTED", ["blacklisted"])).toBe("blacklisted");
    expect(chatLabelFor("REJECTED", ["rejected_and_blacklisted"])).toBe("blacklisted");
    expect(chatLabelFor("EXPIRED", [])).toBe("rejected");
    expect(chatLabelFor("CANCELLED", ["withdrawn"])).toBeNull();
    expect(chatLabelFor("CANCELLED", ["handled_in_whatsapp"])).toBeNull();
  });

  it("new label IDs start high and go above every ID seen", () => {
    expect(nextLabelId([])).toBe(String(FIRST_BOT_LABEL_ID));
    expect(nextLabelId(["1", "2", "5"])).toBe(String(FIRST_BOT_LABEL_ID));
    expect(nextLabelId(["1000", "1003", "x"])).toBe("1004");
  });

  it("remembers label edits: a deleted label of ours is forgotten, a same-named one is used", () => {
    let book = parseLabelBook(undefined);
    book = noteLabelEdit(book, { id: "7", name: "waiting ", deleted: false });
    expect(book.ids.waiting).toBe("7");
    book = noteLabelEdit(book, { id: "8", name: "Waiting", deleted: false }); // already have one
    expect(book.ids.waiting).toBe("7");
    book = noteLabelEdit(book, { id: "7", deleted: true });
    expect(book.ids.waiting).toBeUndefined();
    expect(book.seen).toEqual(["7", "8"]);
    expect(parseLabelBook("not json")).toEqual({ ids: {}, seen: [] });
  });
});

describe("labels on applicants' chats", () => {
  it("a new applicant's chat gets Waiting, and the labels are created once", async () => {
    const t = withLabeler();
    const app = await t.request();
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Waiting"]);
    expect([...t.wa.labels.values()].map((l) => l.name)).toEqual(["Waiting"]);
    expect(t.repo.chatLabelOf(app.id)).toBe("waiting");
    // A second applicant reuses the label.
    await t.request("222222222222222@lid", "97422222222@s.whatsapp.net");
    await t.label();
    expect(t.wa.labelCalls.filter((c) => c.startsWith("create"))).toHaveLength(1);
    expect(t.wa.labelsOn("222222222222222@lid")).toEqual(["Waiting"]);
  });

  it("approval: Waiting becomes Accepted only once WhatsApp approves, after the random wait", async () => {
    const t = withLabeler();
    const app = await t.request();
    await t.label();
    const result = await t.bot.decide(app.id, "approve", "APPROVED", { actor: "user", action: "approved" });
    expect(result).toMatchObject({ ok: true });
    // Queued for its random wait: the label stays Waiting.
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Waiting"]);
    await t.runDecisions();
    expect(t.repo.getApplication(app.id)!.state).toBe("APPROVED");
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Accepted"]);
    // The old label was taken off before the new one went on.
    const calls = t.wa.labelCalls.filter((c) => !c.startsWith("create"));
    expect(calls.slice(-2)).toEqual([`remove ${FIRST_BOT_LABEL_ID} ${LID}`, `add ${FIRST_BOT_LABEL_ID + 1} ${LID}`]);
  });

  it("rejection gives Rejected; rejected and blacklisted gives Blacklisted", async () => {
    const t = withLabeler();
    const a = await t.request();
    const b = await t.request("222222222222222@lid", "97422222222@s.whatsapp.net");
    await t.label();
    await t.bot.decide(a.id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    await t.bot.decide(b.id, "reject", "REJECTED", { actor: "user", action: "rejected_and_blacklisted" });
    await t.runDecisions();
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Rejected"]);
    expect(t.wa.labelsOn("222222222222222@lid")).toEqual(["Blacklisted"]);
  });

  it("a blacklisted phone gets Blacklisted, but only after WhatsApp has rejected the request", async () => {
    const t = withLabeler();
    t.repo.addBlacklist("phone", "97411111111", "spam");
    await t.request();
    expect(await t.label()).toBe("idle");
    expect(t.wa.labelCalls).toEqual([]);
    await t.runDecisions();
    expect(t.wa.updates).toHaveLength(1);
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Blacklisted"]);
  });

  it("timed out gives Rejected; withdrawn takes the label off", async () => {
    const t = withLabeler();
    const a = await t.request();
    await t.request("222222222222222@lid", "97422222222@s.whatsapp.net");
    await t.label();
    t.repo.transition(a.id, "EXPIRED", { actor: "bot", action: "expired" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "222222222222222@lid", phoneJid: "97422222222@s.whatsapp.net", action: "revoked" });
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Rejected"]);
    expect(t.wa.labelsOn("222222222222222@lid")).toEqual([]);
  });

  it("waits while WhatsApp is offline or sending is paused", async () => {
    const t = withLabeler();
    await t.request();
    t.wa.connected = false;
    expect(await t.labeler.process()).toBe("offline");
    t.wa.connected = true;
    t.protection.onStart(); // the random wait after a restart
    expect(await t.labeler.process()).toBe("paused");
    t.advance(24 * 3_600_000);
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Waiting"]);
  });

  it("a failure never touches the application, waits, and gives up on that chat after a few tries", async () => {
    const t = withLabeler();
    const app = await t.request();
    t.wa.failLabels = 100;
    expect(await t.labeler.process()).toBe("failed");
    expect(await t.labeler.process()).toBe("waiting"); // backs off
    for (let i = 1; i < LABEL_GIVE_UP_AFTER; i++) {
      t.advance(LABEL_RETRY_MS);
      expect(await t.labeler.process()).toBe("failed");
    }
    expect(t.repo.listEvents(app.id).map((e) => e.action)).toContain("chat_label_failed");
    t.advance(LABEL_RETRY_MS);
    expect(await t.labeler.process()).toBe("idle");
    expect(t.repo.getApplication(app.id)!.state).toBe("WAITING_REPLY");
    // Approvals still work while labels fail.
    await t.bot.decide(app.id, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t.runDecisions();
    expect(t.repo.getApplication(app.id)!.state).toBe("APPROVED");
    // Labels work again: the next change is labeled.
    t.wa.failLabels = 0;
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Accepted"]);
  });

  it("a label deleted on the phone is created again with a new ID", async () => {
    const t = withLabeler();
    await t.request();
    await t.label();
    t.labeler.onLabelEdit({ id: String(FIRST_BOT_LABEL_ID), deleted: true });
    await t.request("222222222222222@lid", "97422222222@s.whatsapp.net");
    await t.label();
    expect(t.wa.labelCalls).toContain(`create ${FIRST_BOT_LABEL_ID + 1}`);
    expect(t.wa.labelsOn("222222222222222@lid")).toEqual(["Waiting"]);
  });

  it("an existing label with the same name is used instead of making a second one", async () => {
    const t = withLabeler();
    t.labeler.onLabelEdit({ id: "4", name: "Waiting", deleted: false });
    await t.request();
    await t.label();
    expect(t.wa.labelCalls).toEqual([`add 4 ${LID}`]);
  });
});

describe("past applicants", () => {
  it("labels chats of applications that closed before labels existed, open ones first", async () => {
    const t = withLabeler();
    const accepted = await t.request("333333333333333@lid", "97433333333@s.whatsapp.net");
    t.repo.transition(accepted.id, "APPROVED", { actor: "bot", action: "approved_in_whatsapp" });
    const expired = await t.request("222222222222222@lid", "97422222222@s.whatsapp.net");
    t.repo.transition(expired.id, "EXPIRED", { actor: "bot", action: "expired" });
    const withdrew = await t.request("444444444444444@lid", "97444444444@s.whatsapp.net");
    t.repo.transition(withdrew.id, "CANCELLED", { actor: "bot", action: "withdrawn" });
    const open = await t.request();
    // Pretend all four existed before migration 15, then run 15 and 16 again.
    t.repo.db.exec("UPDATE meta SET value = '14' WHERE key = 'schema_version'");
    t.repo.db.exec("ALTER TABLE applications DROP COLUMN chat_label; ALTER TABLE applications DROP COLUMN chat_label_state; ALTER TABLE applications DROP COLUMN chat_label_failures");
    migrate(t.repo.db);
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Waiting"]);
    expect(t.wa.labelsOn("333333333333333@lid")).toEqual(["Accepted"]);
    expect(t.wa.labelsOn("222222222222222@lid")).toEqual(["Rejected"]);
    expect(t.wa.labelsOn("444444444444444@lid")).toEqual([]); // withdrawn: no label
    // The open applicant was labeled first.
    expect(t.wa.labelCalls.find((c) => c.startsWith("add"))).toBe(`add ${FIRST_BOT_LABEL_ID} ${LID}`);
    expect(t.repo.chatLabelOf(open.id)).toBe("waiting");
  });

  it("also labels them when the first labels version already ran", async () => {
    const t = withLabeler();
    const expired = await t.request("222222222222222@lid", "97422222222@s.whatsapp.net");
    t.repo.transition(expired.id, "EXPIRED", { actor: "bot", action: "expired" });
    // State after migration 15 only: the closed application was marked as done.
    t.repo.db.exec("UPDATE applications SET chat_label = NULL, chat_label_state = state; UPDATE meta SET value = '15' WHERE key = 'schema_version'");
    expect(await t.label()).toBe("idle");
    expect(t.wa.labelsOn("222222222222222@lid")).toEqual([]);
    migrate(t.repo.db);
    await t.label();
    expect(t.wa.labelsOn("222222222222222@lid")).toEqual(["Rejected"]);
  });

  it("goes slowly: a random wait after each chat", async () => {
    const t = setup();
    const labeler = new ChatLabeler({ repo: t.repo, wa: t.wa, logger: t.logger, protection: t.protection, gapMs: () => 30_000 });
    for (const n of ["5", "6"]) {
      const jid = `${n.repeat(15)}@lid`;
      t.wa.pending.push({ jid, altJid: `974${n.repeat(8)}@s.whatsapp.net` });
      await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: jid, phoneJid: `974${n.repeat(8)}@s.whatsapp.net`, action: "created" });
    }
    expect(await labeler.process()).toBe("labeled");
    expect(await labeler.process()).toBe("waiting");
    t.advance(30_000);
    expect(await labeler.process()).toBe("labeled");
  });

  it("a person who applies again keeps one label: the old one comes off", async () => {
    const t = withLabeler();
    const first = await t.request();
    await t.label();
    t.repo.transition(first.id, "EXPIRED", { actor: "bot", action: "expired" });
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Rejected"]);
    const again = await t.request();
    expect(again.id).not.toBe(first.id);
    await t.label();
    expect(t.wa.labelsOn(LID)).toEqual(["Waiting"]);
    expect(t.repo.chatLabelOf(first.id)).toBeNull();
    expect(t.repo.chatLabelOf(again.id)).toBe("waiting");
  });
});
