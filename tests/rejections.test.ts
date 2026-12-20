// Part C, rejection visibility: every reject says whether WhatsApp confirmed it,
// rejects wait and retry when WhatsApp is offline or limited, blacklist reasons
// and counts are visible.
import { describe, expect, it } from "vitest";
import { DEFAULT_TEXTS } from "../src/core/texts.ts";
import { GROUP, setup } from "./helpers.ts";

const MIN = 60_000;
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";

async function reviewing(t = setup()) {
  t.wa.pending.push({ jid: LID, altJid: PN });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
  await t.reply("Name: Sample Applicant\nAndrew ID: nosuchid9\nGraduation year: 2028", LID, PN);
  return { t, id: t.repo.listApplications()[0]!.id };
}

/** Move the clock to when the waiting approval or rejection is due (after the random wait). */
const toDue = (t: ReturnType<typeof setup>) => {
  const at = t.repo.pendingGroupOps()[0]?.notBefore;
  if (at) t.setNow(at);
};

const history = async (t: ReturnType<typeof setup>, id: number) => {
  const body = await (await t.web().request(`/applications/${id}`)).text();
  return body.slice(body.indexOf('<ol class="history">'));
};

describe("every reject is logged with WhatsApp's answer", () => {
  it("a reject from the dashboard: 'Rejected in WhatsApp'", async () => {
    const { t, id } = await reviewing();
    const res = await t.web().request(`/applications/${id}/action`, { method: "POST", headers: SAME, body: "action=reject&note=Not%20a%20student" });
    expect(res.status).toBe(303);
    await t.runDecisions();
    const h = await history(t, id);
    expect(h).toContain("Rejected in WhatsApp");
    expect(h).toContain("Rejected by User");
  });

  it("a blacklisted request, rejected on arrival: 'Rejected in WhatsApp'", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "spam");
    t.wa.pending.push({ jid: LID, altJid: PN });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    const app = t.repo.listApplications()[0]!;
    expect(app.state).toBe("REJECTED");
    await t.runDecisions();
    expect(await history(t, app.id)).toContain("Rejected in WhatsApp");
  });

  it("a failed reject says so, with the error, and changes nothing", async () => {
    const { t, id } = await reviewing();
    t.wa.queuedResults.push({ ok: false, gone: false, error: "not-authorized" });
    await t.bot.decide(id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    await t.runDecisions();
    expect(t.repo.getApplication(id)!.state).toBe("NEEDS_REVIEW");
    const h = await history(t, id);
    expect(h).toContain("Reject failed in WhatsApp");
    expect(h).toContain("not-authorized");
  });

  it("a blacklisted request whose reject fails: the failure is in the history", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "spam");
    t.wa.queuedResults.push({ ok: false, gone: false, error: "bad-request" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    await t.runDecisions();
    const h = await history(t, t.repo.listApplications()[0]!.id);
    expect(h).toContain("Reject failed in WhatsApp");
    expect(h).toContain("bad-request");
  });
});

describe("rejects wait and are retried", () => {
  it("WhatsApp offline: the reject waits in the queue and goes when it's back", async () => {
    const { t, id } = await reviewing();
    t.wa.connected = false;
    const r = await t.bot.decide(id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    expect(r).toMatchObject({ ok: true, queued: expect.any(String) });
    expect(t.repo.getApplication(id)!.state).toBe("NEEDS_REVIEW");
    toDue(t);
    expect(await t.bot.processGroupOps()).toBe("offline");
    t.wa.connected = true;
    // Back online: still not right away (95 minutes at random 0.5).
    expect(await t.bot.processGroupOps()).toBe("waiting");
    t.advance(95 * MIN);
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(t.repo.getApplication(id)!.state).toBe("REJECTED");
    expect(await history(t, id)).toContain("Rejected in WhatsApp");
  });

  it("the connection drops during the call: tried again", async () => {
    const { t, id } = await reviewing();
    const real = t.wa.updateJoinRequest.bind(t.wa);
    let calls = 0;
    t.wa.updateJoinRequest = async (g, r, a) => {
      calls++;
      if (calls === 1) {
        t.wa.connected = false;
        return { ok: false, gone: false, error: "Connection Closed" };
      }
      return real(g, r, a);
    };
    const first = await t.bot.decide(id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    expect(first).toMatchObject({ ok: true, queued: expect.any(String) });
    toDue(t);
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(await history(t, id)).toContain("WhatsApp wasn&#39;t connected; trying again");
    t.wa.connected = true;
    t.advance(2 * MIN);
    expect(await t.bot.processGroupOps()).toBe("ran");
    expect(t.repo.getApplication(id)!.state).toBe("REJECTED");
  });

  it("the group-operation limit: the reject waits for its turn, then is confirmed", async () => {
    const { t, id } = await reviewing();
    const r = await t.bot.decide(id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    expect(r).toMatchObject({ ok: true, queued: expect.any(String) });
    toDue(t);
    // Someone else's approval just ran: the next operation waits 30 to 120 seconds.
    t.repo.setMeta("next_group_op_at", new Date(t.clock.now.getTime() + 75_000).toISOString());
    expect(await t.bot.processGroupOps()).toBe("waiting");
    t.advance(75_000);
    expect(await t.bot.processGroupOps()).toBe("ran");
    const h = await history(t, id);
    expect(h).toContain("Rejection waiting in the WhatsApp queue");
    expect(h).toContain("Rejected in WhatsApp");
  });
});

describe("blacklist visibility", () => {
  it("Checks say 'On the blacklist: <reason>'", async () => {
    const { t, id } = await reviewing();
    t.repo.addBlacklist("phone", "97411111111", "Repeated spam requests");
    const body = await (await t.web().request(`/applications/${id}`)).text();
    expect(body).toContain("On the blacklist: Repeated spam requests (their phone number).");
  });

  it("the blacklist page shows how many times each entry rejected someone, and when", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "spam");
    t.repo.addBlacklist("andrew_id", "spammer1", "not a student");
    t.wa.pending.push({ jid: LID, altJid: PN });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
    const entries = t.repo.listBlacklist();
    expect(entries.find((e) => e.value === "97411111111")).toMatchObject({ hits: 1, lastHitAt: t.clock.now.toISOString() });
    expect(entries.find((e) => e.value === "spammer1")).toMatchObject({ hits: 0, lastHitAt: null });
    const page = await (await t.web().request("/blacklist")).text();
    expect(page).toContain('<th scope="col">Rejected</th><th scope="col">Last rejected</th>');
    expect(page).toContain('<td data-label="Rejected">1 time</td>');
    expect(page).toContain('<td data-label="Last rejected">10 Dec 2026, 12:00</td>');
    expect(page).toContain('<td data-label="Rejected">0 times</td>');
    expect(page).toContain('<td data-label="Last rejected">never</td>');
  });

  it("an Andrew ID on the blacklist counts when it rejects someone after they reply", async () => {
    const t = setup();
    t.repo.addBlacklist("andrew_id", "nosuchid9", "not a student");
    await reviewing(t);
    expect(t.repo.listBlacklist()[0]).toMatchObject({ hits: 1 });
    await t.runDecisions();
    expect(t.repo.listApplications()[0]!.state).toBe("REJECTED");
  });
});

describe("groups without an Andrew ID field", () => {
  it("hide the 'No Andrew ID / open the CMU directory' text", async () => {
    const t = setup();
    t.settings.groups.save(GROUP, { form: [{ id: "name", label: "Name", type: "name" }], texts: { ...DEFAULT_TEXTS } });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.reply("Name: Sample Applicant", LID);
    const id = t.repo.listApplications()[0]!.id;
    const body = await (await t.web().request(`/applications/${id}`)).text();
    expect(body).not.toContain("No Andrew ID was found");
    expect(body).not.toContain("Open the CMU directory");
    // With the default form (it has an Andrew ID field) the text is there.
    const other = setup();
    await other.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await other.reply("Name: Sample Applicant", LID);
    const withField = await (await other.web().request(`/applications/${other.repo.listApplications()[0]!.id}`)).text();
    expect(withField).toContain("No Andrew ID was found");
  });
});
