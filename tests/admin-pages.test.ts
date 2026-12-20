import { describe, expect, it } from "vitest";
import { nextDailyRun } from "../src/scheduler/fajr.ts";
import { GROUP, setup } from "./helpers.ts";

const NEW_GROUP = "120363999999999999@g.us";
const LID = "111111111111111@lid";
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };

function withApp(env: Record<string, string> = {}) {
  const t = setup({ env });
  t.wa.groups = [
    { jid: GROUP, name: "Test Group", size: 40, botIsAdmin: true, approvalRequired: true },
    { jid: NEW_GROUP, name: "New Group", size: 12, botIsAdmin: false, approvalRequired: false },
  ];
  const app = t.web();
  const get = async (path: string) => {
    const res = await app.request(path);
    return { status: res.status, body: await res.text(), headers: res.headers };
  };
  const post = (path: string, form: Record<string, string>, headers: Record<string, string> = SAME) =>
    app.request(path, { method: "POST", headers, body: new URLSearchParams(form).toString() });
  return { t, app, get, post };
}

describe("/status", () => {
  it("shows connected state, masked number, group, outbox and daily job", async () => {
    const { t, get } = withApp();
    t.wa.own = ["97412345687@s.whatsapp.net"];
    t.repo.enqueue({ kind: "summary", toJid: "x@s.whatsapp.net", body: "x", applicationId: null });
    const { status, body } = await get("/status");
    expect(status).toBe(200);
    expect(body).toContain("Connected since");
    expect(body).toContain("974******87");
    expect(body).not.toContain("97412345687");
    expect(body).toContain("<dt>Bot is admin</dt><dd>yes</dd>");
    expect(body).toContain("<dt>Approve new participants</dt><dd>on</dd>");
    expect(body).toContain("<dt>Messages waiting</dt><dd>1</dd>");
    expect(body).toContain("<dt>Sent today</dt><dd>0 of 60</dd>");
    expect(body).toContain("Today's Fajr");
    expect(body).not.toContain('role="alert"');
  });

  it("shows each WhatsApp state in words", async () => {
    const { t, get } = withApp();
    t.wa.connected = false;
    t.wa.own = [];
    for (const [state, label] of [
      ["connecting", "Connecting"],
      ["waiting_for_link", "Waiting for link (not linked yet)"],
      ["logged_out", "Logged out"],
      ["stopped", "Stopped"],
    ] as const) {
      t.wa.status = { state, since: "2026-12-10T08:00:00.000Z", reason: state === "logged_out" ? "Logged out from the phone" : undefined };
      const { body } = await get("/status");
      expect(body).toContain(`${label} since 10 Dec 2026, 11:00`);
      expect(body).toContain("WhatsApp is not connected");
    }
    expect((await get("/status")).body).toContain("not linked");
  });

  it("warns per enabled group when the bot is not admin or approval is off", async () => {
    const { t, get } = withApp();
    t.settings.groups.save(NEW_GROUP, { enabled: true, name: "New Group" });
    const { body } = await get("/status");
    expect(body).toContain("<h2>Groups being screened</h2>");
    expect(body).toContain("The bot is not an admin of this group");
    expect(body).toContain("&quot;Approve new participants&quot; is off");
    expect(body).toContain("<dt>Waiting for a decision</dt><dd>0</dd>");
  });

  it("warns when no group is switched on, or the bot left a group", async () => {
    const t1 = withApp({ GROUP_JID: "", GROUP_NAME: "" });
    expect((await t1.get("/status")).body).toContain("No group is switched on");
    const t2 = withApp();
    t2.t.wa.groups = [];
    expect((await t2.get("/status")).body).toContain("The bot is not in this group");
  });
});

describe("nextDailyRun", () => {
  const today = "2026-12-11";
  const fajr = new Date("2026-12-11T01:48:00Z");
  const tomorrow = new Date("2026-12-12T01:48:00Z");
  it("is today's Fajr before it, tomorrow's after a run, and due otherwise", () => {
    expect(nextDailyRun(new Date("2026-12-11T00:00:00Z"), fajr, tomorrow, "2026-12-10", today)).toBe(fajr);
    expect(nextDailyRun(new Date("2026-12-11T05:00:00Z"), fajr, tomorrow, today, today)).toBe(tomorrow);
    expect(nextDailyRun(new Date("2026-12-11T05:00:00Z"), fajr, tomorrow, "2026-12-10", today)).toBe("due");
  });
});

describe("/whatsapp linking", () => {
  it("shows the QR as an inline SVG and reloads itself while waiting", async () => {
    const { t, get } = withApp();
    t.wa.connected = false;
    const { body } = await get("/whatsapp");
    expect(body).toContain("<svg");
    expect(body).toContain('<meta http-equiv="refresh" content="5">');
    expect(body).toContain('href="/whatsapp/pair"');
    expect(body).not.toMatch(/<script/i);
  });

  it("does not reload or show a QR when connected, and offers Unlink", async () => {
    const { get } = withApp();
    const { body } = await get("/whatsapp");
    expect(body).not.toContain("<svg");
    expect(body).not.toContain("http-equiv");
    expect(body).toContain(">Unlink this WhatsApp</button>");
  });

  it("unlink goes through a confirm page, then logs out and returns to the link screen", async () => {
    const { t, get, post } = withApp();
    const confirm = await get("/whatsapp/confirm?action=unlink");
    expect(confirm.body).toContain('<form method="post" action="/whatsapp/action">');
    expect(confirm.body).toContain("deletes the saved login in data/auth/");
    expect(t.wa.unlinkCalls).toBe(0);
    const res = await post("/whatsapp/action", { action: "unlink" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/whatsapp?done=unlink");
    expect(t.wa.unlinkCalls).toBe(1);
    const after = await get("/whatsapp");
    expect(after.body).toContain("Waiting for link");
    expect(after.body).toContain("<svg");
  });

  it("refuses a cross-site unlink", async () => {
    const { t, post } = withApp();
    const res = await post("/whatsapp/action", { action: "unlink" }, { origin: "https://evil.example", host: "127.0.0.1:8080", "content-type": "application/x-www-form-urlencoded" });
    expect(res.status).toBe(403);
    expect(t.wa.unlinkCalls).toBe(0);
  });

  it("offers 'Link again' when logged out and 'Reconnect' when stopped", async () => {
    const { t, get, post } = withApp();
    t.wa.connected = false;
    t.wa.status = { state: "logged_out", since: "2026-12-10T08:00:00.000Z", reason: "WhatsApp logged this device out." };
    expect((await get("/whatsapp")).body).toContain("Link again");
    t.wa.status = { state: "stopped", since: "2026-12-10T08:00:00.000Z", reason: "Replaced by another program." };
    expect((await get("/whatsapp")).body).toContain("Reconnect with the saved login");
    await post("/whatsapp/action", { action: "reconnect" });
    expect(t.wa.reconnectCalls).toBe(1);
  });
});

describe("pairing code", () => {
  it("asks WhatsApp for a code for the typed number and shows it with a warning", async () => {
    const { t, get, post } = withApp();
    t.wa.connected = false;
    const form = await get("/whatsapp/pair");
    expect(form.body).toContain("may not work with the Baileys version");
    expect(form.body).not.toContain("http-equiv"); // no reload while typing
    const res = await post("/whatsapp/pair", { phone: "+974 1234 5678" });
    expect(res.status).toBe(303);
    expect(t.wa.pairingRequests).toEqual(["97412345678"]);
    const code = await get("/whatsapp/pair/code");
    expect(code.body).toContain("ABCD-1234");
    expect(code.body).toContain("Link with phone number instead");
  });

  it("rejects an invalid number and refuses when already linked", async () => {
    const { t, post } = withApp();
    t.wa.connected = false;
    expect((await post("/whatsapp/pair", { phone: "abc" })).status).toBe(400);
    t.wa.connected = true;
    expect((await post("/whatsapp/pair", { phone: "97412345678" })).status).toBe(409);
    expect(t.wa.pairingRequests).toEqual([]);
  });

  it("the code page says Linked once it worked", async () => {
    const { get } = withApp();
    expect((await get("/whatsapp/pair/code")).body).toContain("WhatsApp is linked.");
  });
});

describe("/settings: groups", () => {
  it("lists every group the bot is in, with members, admin, approval and an on/off switch", async () => {
    const { get } = withApp();
    const { body } = await get("/settings");
    expect(body).toContain("Screened (1)");
    expect(body).toContain('<td dir="auto">Test Group</td>');
    expect(body).toContain('<input type="hidden" name="enable" value="0">'); // Test Group is on: offer "Switch off"
    expect(body).toContain("Other groups (1)");
    expect(body).not.toContain("New Group"); // the rest only after a search
    const all = (await get("/settings?search=1")).body;
    expect(all).toContain('<input type="hidden" name="enable" value="1">'); // New Group is off
    expect(all).toContain(`href="/settings/groups/${encodeURIComponent(NEW_GROUP)}"`);
    // Not admin and approval off: "Switch on" is disabled, with the reason.
    expect(all).toContain("disabled");
    expect(all).toContain("Can't switch on: The bot isn&#39;t an admin.");
  });

  it("switching a group on and off; the agent can't", async () => {
    const { t, post } = withApp();
    // The server refuses to switch on a group where the bot isn't admin, even if the button is bypassed.
    const refused = await post("/settings/groups/toggle", { jid: NEW_GROUP, enable: "1" });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("The bot isn&#39;t an admin");
    expect(t.settings.groups.isEnabled(NEW_GROUP)).toBe(false);
    t.wa.groups[1] = { ...t.wa.groups[1]!, botIsAdmin: true, approvalRequired: true };
    const res = await post("/settings/groups/toggle", { jid: NEW_GROUP, enable: "1", q: "", search: "1" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Screening is on for New Group.");
    expect(t.settings.groups.get(NEW_GROUP)).toMatchObject({ enabled: true, name: "New Group" });
    expect((await post("/settings/groups/toggle", { jid: "123@g.us", enable: "1" })).status).toBe(400);
    const agent = await t.web("agent").request("/settings/groups/toggle", { method: "POST", headers: SAME, body: `jid=${encodeURIComponent(GROUP)}&enable=0` });
    expect(agent.status).toBe(403);
    expect(t.settings.groups.isEnabled(GROUP)).toBe(true);
  });

  it("each group has its own name, message texts and form", async () => {
    const { t, get, post } = withApp();
    const page = await get(`/settings/groups/${encodeURIComponent(GROUP)}`);
    expect(page.body).toContain("We only use these details to confirm you&#39;re a CMU student");
    expect(page.body).toContain('name="expired_on" value="1" form="texts-form" checked');
    expect(page.body).not.toContain('name="approved_on" value="1" checked');
    const bad = await post(`/settings/groups/${encodeURIComponent(GROUP)}`, {
      name: "Test Group", intro: "no form here", reminder: "r", received: "x", alsoReceived: "a", approved: "y", rejected: "n", expired: "e",
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("The intro must contain {FORM}");
    const ok = await post(`/settings/groups/${encodeURIComponent(GROUP)}`, {
      name: "The Test Group", intro: "Hi, joining {GROUP_NAME}?\n{FORM}", reminder: "Reminder for {GROUP_NAME}", received: "Got it", alsoReceived: "Also {GROUP_NAME}",
      approved: "Welcome to {GROUP_NAME}", approved_on: "1", rejected: "No", expired: "Closed",
    });
    expect(ok.status).toBe(303);
    const g = t.settings.groups.get(GROUP)!;
    expect(g.name).toBe("The Test Group");
    expect(g.texts.approved).toEqual({ on: true, text: "Welcome to {GROUP_NAME}" });
    expect(g.texts.expired.on).toBe(false);
    // The page no longer has the reminder: saving without it keeps the saved one.
    const again = await post(`/settings/groups/${encodeURIComponent(GROUP)}`, {
      name: "The Test Group", intro: "Hi, joining {GROUP_NAME}?\n{FORM}", received: "Got it", alsoReceived: "Also {GROUP_NAME}",
      approved: "Welcome to {GROUP_NAME}", approved_on: "1", rejected: "No", expired: "Closed",
    });
    expect(again.status).toBe(303);
    expect(t.settings.groups.get(GROUP)!.texts.reminder).toBe("Reminder for {GROUP_NAME}");
    const form = await post(`/settings/groups/${encodeURIComponent(GROUP)}/form`, { count: "1", id_0: "", label_0: "Your name", type_0: "text" });
    expect(form.status).toBe(303);
    expect(t.settings.groups.formFor(GROUP)).toEqual([{ id: "your_name", label: "Your name", type: "text" }]);
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    // First a short opener; once they write, the group's intro with its form.
    expect(t.queued()[0]?.kind).toBe("opener");
    expect(t.queued()[0]?.body).toContain("The Test Group");
    await t.bot.handleText({ fromJid: LID, text: "hi" });
    expect(t.queued().find((m) => m.kind === "form")?.body).toBe("Hi, joining The Test Group?\nYour name:");
  });

  it("escapes group names from WhatsApp", async () => {
    const { t, get } = withApp();
    t.wa.groups.push({ jid: "1@g.us", name: "<script>x</script>", size: 1, botIsAdmin: true, approvalRequired: true });
    const { body } = await get("/settings?refresh=1&search=1");
    expect(body).not.toContain("<script>x");
    expect(body).toContain("&lt;script&gt;x&lt;/script&gt;");
  });
});

describe("several groups", () => {
  async function twoGroups() {
    const t = setup();
    t.settings.groups.save(NEW_GROUP, { enabled: true, name: "New Group" });
    return t;
  }

  it("ignores everything about groups that are switched off", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: NEW_GROUP, requesterJid: LID, action: "created" });
    expect(t.repo.listApplications()).toHaveLength(0);
    t.settings.groups.save(GROUP, { enabled: false });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    expect(t.repo.listApplications()).toHaveLength(0);
    expect(await t.bot.reconcile()).toEqual({ created: 0, cancelled: 0, approved: 0 });
  });

  it("each request uses its own group's name and texts", async () => {
    const t = await twoGroups();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.bot.handleJoinRequest({ groupJid: NEW_GROUP, requesterJid: "2@lid", action: "created" });
    // Openers, then the intro with the form once they write: each in its own group's words.
    expect(t.queued().map((m) => m.body).join("|")).toMatch(/Test Group.*\|.*New Group/);
    await t.bot.handleText({ fromJid: "1@lid", text: "hi" });
    await t.bot.handleText({ fromJid: "2@lid", text: "hi" });
    const forms = t.queued().filter((m) => m.kind === "form").map((m) => m.body);
    expect(forms[0]).toContain("joining Test Group");
    expect(forms[1]).toContain("joining New Group");
  });

  it("one person, two groups: one form, an 'also received' note, and one reply counts for both", async () => {
    const t = await twoGroups();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleJoinRequest({ groupJid: NEW_GROUP, requesterJid: LID, action: "created" });
    // One opener for the person (one private chat); the second request waits with it.
    expect(t.queued().map((m) => m.kind)).toEqual(["opener"]);
    await t.flush();
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027");
    const apps = t.repo.listApplications();
    expect(apps.map((a) => [a.groupJid, a.state, a.andrewId]).sort()).toEqual([
      [NEW_GROUP, "NEEDS_REVIEW", "aali"],
      [GROUP, "NEEDS_REVIEW", "aali"],
    ].sort());
    // One "received", not two.
    expect(t.queued().filter((m) => m.kind === "received")).toHaveLength(1);
    for (const a of apps) expect(t.repo.listMessages(a.id).filter((m) => m.direction === "in")).toHaveLength(1);
  });

  it("a second request after they already replied goes straight to review with their messages", async () => {
    const t = await twoGroups();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.flush();
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027");
    await t.bot.handleJoinRequest({ groupJid: NEW_GROUP, requesterJid: LID, action: "created" });
    const second = t.repo.listApplications().find((a) => a.groupJid === NEW_GROUP)!;
    expect(second).toMatchObject({ state: "NEEDS_REVIEW", andrewId: "aali" });
    expect(t.repo.listMessages(second.id).filter((m) => m.direction === "in")).toHaveLength(1);
  });

  it("an old application in a switched-off group is still decided in its own group", async () => {
    const t = setup();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const old = t.repo.listApplications()[0]!;
    t.settings.groups.save(GROUP, { enabled: false });
    t.settings.groups.save(NEW_GROUP, { enabled: true, name: "New Group" });
    t.wa.pending = [];
    expect(await t.bot.reconcile()).toEqual({ created: 0, cancelled: 0, approved: 0 });
    expect(t.repo.getApplication(old.id)?.state).toBe("WAITING_REPLY");
    t.wa.pending.push({ jid: LID });
    const result = await t.bot.decide(old.id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    expect(result.ok).toBe(true);
    await t.runDecisions();
    expect(t.wa.updates.at(-1)).toMatchObject({ groupJid: GROUP, requesterJid: LID });
  });

  it("reconciles every enabled group", async () => {
    const t = await twoGroups();
    t.wa.pending.push({ jid: "1@lid" });
    const r = await t.bot.reconcile();
    expect(r.created).toBe(2); // the fake lists the same pending person for both groups
    expect(new Set(t.repo.listApplications().map((a) => a.groupJid))).toEqual(new Set([GROUP, NEW_GROUP]));
  });

  it("sends the group's approved message only when it's switched on", async () => {
    const t = setup();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.flush();
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027");
    const id = t.repo.listApplications()[0]!.id;
    const g = t.settings.groups.get(GROUP)!;
    t.settings.groups.save(GROUP, { texts: { ...g.texts, approved: { on: true, text: "Welcome to {GROUP_NAME}" } } });
    const res = await t.web("user").request(`/applications/${id}/action`, { method: "POST", headers: SAME, body: "action=approve" });
    expect(res.status).toBe(303);
    await t.runDecisions();
    expect(t.queued().find((m) => m.kind === "approved")?.body).toBe("Welcome to Test Group");
  });

  it("filters the list by group and shows the group column", async () => {
    const t = await twoGroups();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.bot.handleJoinRequest({ groupJid: NEW_GROUP, requesterJid: "2@lid", action: "created" });
    const all = await (await t.web().request("/?tab=waiting")).text();
    expect(all).toContain("<th scope=\"col\">Group</th>");
    expect(all).toContain(">Applicant #1</a>");
    expect(all).toContain(">Applicant #2</a>");
    const one = await (await t.web().request(`/?tab=waiting&group=${encodeURIComponent(NEW_GROUP)}`)).text();
    expect(one).not.toContain(">Applicant #1</a>");
    expect(one).toContain(">Applicant #2</a>");
  });

  it("a blacklist entry can be limited to one group", async () => {
    const t = await twoGroups();
    t.repo.addBlacklist("phone", "97411111111", "only here", NEW_GROUP);
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: "97411111111@s.whatsapp.net", action: "created" });
    await t.bot.handleJoinRequest({ groupJid: NEW_GROUP, requesterJid: "x@lid", phoneJid: "97411111111@s.whatsapp.net", action: "created" });
    const states = Object.fromEntries(t.repo.listApplications().map((a) => [a.groupJid, a.state]));
    expect(states).toEqual({ [GROUP]: "WAITING_REPLY", [NEW_GROUP]: "REJECTED" });
  });
});

describe("migration 004 on existing data", () => {
  it("turns the group chosen in the dashboard (M9) into the first enabled group, keeping its form", async () => {
    const Database = (await import("better-sqlite3")).default;
    const { copyFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { migrate } = await import("../src/db/connection.ts");
    const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "db", "migrations");
    const dir = mkdtempSync(join(tmpdir(), "mig3-"));
    for (const f of ["001_init.sql", "002_accounts.sql", "003_conversations.sql"]) copyFileSync(join(migrations, f), join(dir, f));
    const db = new Database(":memory:");
    migrate(db, dir);
    db.exec(`INSERT INTO meta (key, value) VALUES ('group_jid', '${NEW_GROUP}'), ('group_name', 'CMU-Q Group'),
      ('form_fields', '[{"id":"name","label":"Full name","type":"text"}]')`);
    migrate(db);
    expect(db.prepare("SELECT jid, enabled, name, form_json FROM groups").all()).toEqual([
      // Migration 006 later makes the first Text field a Name field.
      { jid: NEW_GROUP, enabled: 1, name: "CMU-Q Group", form_json: '[{"id":"name","label":"Full name","type":"name"}]' },
    ]);
  });
});
