import { describe, expect, it } from "vitest";
import { nextDailyRun } from "../src/scheduler/fajr.ts";
import { createApp } from "../src/web/server.ts";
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
  const app = createApp({ repo: t.repo, bot: t.bot, wa: t.wa, settings: t.settings, config: t.config, logger: t.logger });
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
      expect(body).toContain(`${label} since 2026-12-10 11:00`);
      expect(body).toContain("WhatsApp is not connected");
    }
    expect((await get("/status")).body).toContain("not linked");
  });

  it("warns when the bot is not admin or approval is off", async () => {
    const { t, get } = withApp();
    t.settings.setGroup(NEW_GROUP, "New Group");
    const { body } = await get("/status");
    expect(body).toContain("The bot is not an admin of this group");
    expect(body).toContain("&quot;Approve new participants&quot; is off");
  });

  it("warns when no group is chosen or the bot is not in it", async () => {
    const t1 = withApp({ GROUP_JID: "", GROUP_NAME: "" });
    expect((await t1.get("/status")).body).toContain("No group is chosen yet");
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

describe("/settings: switching the guarded group", () => {
  it("lists every group with members, admin and approval", async () => {
    const { get } = withApp();
    const { body } = await get("/settings");
    expect(body).toContain("Groups the bot is in (2)");
    expect(body).toContain('<label for="g0">New Group</label>');
    expect(body).toContain('value="120363000000000000@g.us" required checked');
  });

  it("confirm page warns about open applications and problems with the new group", async () => {
    const { t, get } = withApp();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const { status, body } = await get(`/settings/confirm?group=${encodeURIComponent(NEW_GROUP)}&name=New%20Group`);
    expect(status).toBe(200);
    expect(body).toContain("1 open application(s) belong to the current group");
    expect(body).toContain("The bot is not an admin of this group");
    expect(body).toContain('>Confirm: guard New Group as "New Group"</button>');
  });

  it("saves to the database, and the database wins over .env", async () => {
    const { t, post } = withApp();
    const res = await post("/settings", { group: NEW_GROUP, name: "The New Group" });
    expect(res.status).toBe(303);
    expect(t.repo.getMeta("group_jid")).toBe(NEW_GROUP);
    expect(t.settings.groupJid()).toBe(NEW_GROUP);
    expect(t.settings.groupName()).toBe("The New Group");
    expect(t.settings.source()).toBe("dashboard");
  });

  it("refuses groups the bot is not in, and an empty name", async () => {
    const { t, post } = withApp();
    expect((await post("/settings", { group: "123@g.us", name: "X" })).status).toBe(400);
    expect((await post("/settings", { group: NEW_GROUP, name: "  " })).status).toBe(400);
    expect(t.repo.getMeta("group_jid")).toBeUndefined();
  });

  it("escapes group names from WhatsApp", async () => {
    const { t, get } = withApp();
    t.wa.groups.push({ jid: "1@g.us", name: "<script>x</script>", size: 1, botIsAdmin: true, approvalRequired: true });
    const { body } = await get("/settings?refresh=1");
    expect(body).not.toContain("<script>x");
    expect(body).toContain("&lt;script&gt;x&lt;/script&gt;");
  });
});

describe("after a group switch", () => {
  async function switched() {
    const t = setup();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const old = t.repo.listApplications()[0]!;
    t.settings.setGroup(NEW_GROUP, "New Group");
    return { t, old };
  }

  it("screens requests for the new group only, using the new name", async () => {
    const { t } = await switched();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "222@lid", action: "created" });
    await t.bot.handleJoinRequest({ groupJid: NEW_GROUP, requesterJid: "333@lid", action: "created" });
    const apps = t.repo.listApplications();
    expect(apps.map((a) => a.requesterJid).sort()).toEqual(["111111111111111@lid", "333@lid"]);
    expect(apps.find((a) => a.requesterJid === "333@lid")?.groupJid).toBe(NEW_GROUP);
    const intros = [];
    for (let m = t.repo.nextUnsent(5); m; m = t.repo.nextUnsent(5)) {
      intros.push(m.body);
      t.repo.markSent(m.id);
    }
    expect(intros.at(-1)).toContain("joining New Group");
  });

  it("decides an old application in its own group", async () => {
    const { t, old } = await switched();
    const result = await t.bot.decide(old.id, "reject", "REJECTED", { actor: "mo", action: "rejected" });
    expect(result.ok).toBe(true);
    expect(t.wa.updates.at(-1)).toMatchObject({ groupJid: GROUP, requesterJid: LID });
  });

  it("reconcile leaves the old group's open applications alone", async () => {
    const { t, old } = await switched();
    t.wa.pending = []; // the new group has no pending requests
    expect(await t.bot.reconcile()).toEqual({ created: 0, cancelled: 0, approved: 0 });
    expect(t.repo.getApplication(old.id)?.state).toBe("WAITING_REPLY");
  });

  it("still notices a withdrawal in the old group", async () => {
    const { t, old } = await switched();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "revoked" });
    expect(t.repo.getApplication(old.id)?.state).toBe("CANCELLED");
  });

  it("ignores join requests when no group is chosen", async () => {
    const t = setup({ env: { GROUP_JID: "", GROUP_NAME: "" } });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    expect(t.repo.listApplications()).toHaveLength(0);
    expect(await t.bot.reconcile()).toEqual({ created: 0, cancelled: 0, approved: 0 });
  });
});
