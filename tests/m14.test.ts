import { describe, expect, it } from "vitest";
import { AlertMonitor } from "../src/alerts.ts";
import { activeAlerts, newAlerts } from "../src/core/alerts.ts";
import { csvCell, parseCsv, toCsv, unprotect } from "../src/core/csv.ts";
import { parseImportFile } from "../src/core/importing.ts";
import { warmupCap, warmupDay } from "../src/core/warmup.ts";
import { GROUP, setup } from "./helpers.ts";

const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const DAY = 86_400_000;

describe("CSV", () => {
  it("quotes when needed and blocks spreadsheet formulas", () => {
    expect(csvCell('a "b", c')).toBe('"a ""b"", c"');
    expect(csvCell("=HYPERLINK(evil)")).toBe("'=HYPERLINK(evil)");
    expect(csvCell("+97411111111")).toBe("'+97411111111");
    expect(csvCell(null)).toBe("");
    expect(unprotect("'=SUM(1)")).toBe("=SUM(1)");
  });

  it("reads back what it writes, including newlines and quotes in cells", () => {
    const text = toCsv(["a", "b"], [["x, y", 'say "hi"'], ["line1\nline2", ""]]);
    expect(parseCsv(text)).toEqual([["a", "b"], ["x, y", 'say "hi"'], ["line1\nline2", ""]]);
  });
});

describe("warm-up", () => {
  const start = "2026-12-01T00:00:00.000Z";
  it("starts at 20 and reaches the normal cap after 14 days", () => {
    expect(warmupCap(60, start, new Date(start))).toBe(20);
    expect(warmupCap(60, start, new Date(Date.parse(start) + 7 * DAY))).toBe(40);
    expect(warmupCap(60, start, new Date(Date.parse(start) + 14 * DAY))).toBe(60);
    expect(warmupCap(15, start, new Date(start))).toBe(15); // a cap below 20 is never raised
    expect(warmupCap(60, undefined, new Date(start))).toBe(60);
    expect(warmupDay(start, new Date(Date.parse(start) + 3.5 * DAY))).toBe(4);
  });

  it("a new link starts it, the outbox follows it, and it can be switched off", () => {
    const t = setup();
    expect(t.settings.dailyCap()).toBe(60);
    t.settings.startWarmup();
    expect(t.settings.dailyCap()).toBe(20);
    expect(t.settings.warmupDay()).toBe(1);
    t.settings.setWarmupEnabled(false);
    expect(t.settings.dailyCap()).toBe(60);
  });

  it("the outbox stops at the warm-up cap", async () => {
    const t = setup();
    t.settings.startWarmup();
    for (let i = 0; i < 21; i++) t.repo.enqueue({ kind: "summary", toJid: `${i}@s.whatsapp.net`, body: "x", applicationId: null });
    await t.flush();
    expect(t.wa.sent).toHaveLength(20);
    expect(await t.outbox.step()).toBe("capped");
  });
});

describe("alerts", () => {
  const now = new Date("2026-12-10T10:00:00.000Z");
  it("decides which alerts are active", () => {
    const base = { now, failedMessages: 0 };
    expect(activeAlerts({ ...base, link: { state: "connected", since: "2026-12-10T00:00:00.000Z" } })).toEqual([]);
    expect(activeAlerts({ ...base, link: { state: "connecting", since: "2026-12-10T09:55:00.000Z" } })).toEqual([]); // 5 minutes: not yet
    expect(activeAlerts({ ...base, link: { state: "connecting", since: "2026-12-10T09:49:00.000Z" } }).map((a) => a.key)).toEqual(["disconnected"]);
    expect(activeAlerts({ ...base, link: { state: "logged_out", since: "2026-12-10T09:59:00.000Z" } }).map((a) => a.key)).toEqual(["logged_out"]);
    const groups = [
      { jid: "1@g.us", name: "A", botIsAdmin: false, approvalRequired: true, present: true },
      { jid: "2@g.us", name: "B", botIsAdmin: true, approvalRequired: false, present: true },
      { jid: "3@g.us", name: "C", botIsAdmin: false, approvalRequired: false, present: false },
    ];
    expect(activeAlerts({ ...base, failedMessages: 2, link: { state: "connected", since: "x" }, groups }).map((a) => a.key)).toEqual([
      "admin:1@g.us",
      "approval:2@g.us",
      "gone:3@g.us",
      "failed:2",
    ]);
    expect(newAlerts([{ key: "a", text: "" }, { key: "b", text: "" }], ["a"]).map((a) => a.key)).toEqual(["b"]);
  });

  it("sends each alert once until it clears, never with applicant details, and retries a failed send", async () => {
    const t = setup();
    const posted: string[] = [];
    let fail = true;
    const monitor = new AlertMonitor({
      repo: t.repo,
      wa: t.wa,
      settings: t.settings,
      logger: t.logger,
      post: async (_url, text) => {
        if (fail) throw new Error("network down");
        posted.push(text);
      },
    });
    expect(await monitor.tick()).toEqual([]); // no URL: nothing
    t.settings.setAlertUrl("https://ntfy.sh/test-topic");
    t.wa.groups = [{ jid: GROUP, name: "Test Group", size: 3, botIsAdmin: true, approvalRequired: true }];
    t.wa.connected = false;
    t.wa.status = { state: "logged_out", since: t.clock.now.toISOString() };
    expect(await monitor.tick()).toEqual([]); // the send failed
    fail = false;
    t.advance(60_000);
    expect(await monitor.tick()).toEqual(["Bawwab: WhatsApp logged the bot out. Link it again on the dashboard's WhatsApp page."]);
    t.advance(60_000);
    expect(await monitor.tick()).toEqual([]); // still active: not sent again
    t.wa.connected = true; // cleared
    await monitor.tick();
    t.wa.connected = false;
    t.advance(60_000);
    expect(await monitor.tick()).toHaveLength(1); // active again: sent again
    expect(posted).toHaveLength(2);
  });

  it("can message the admin on WhatsApp when someone reaches Needs review (off by default)", async () => {
    const t = setup();
    const run = async (jid: string) => {
      await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: jid, action: "created" });
      await t.flush();
      await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027", jid);
    };
    await run("1@lid");
    expect(t.queued().some((m) => m.kind === "alert")).toBe(false);
    t.settings.setNotifyAdminOnReview(true);
    await run("2@lid");
    const alert = t.queued().find((m) => m.kind === "alert")!;
    expect(alert.toJid).toBe("97499999999@s.whatsapp.net");
    expect(alert.body).toBe("Bawwab: Applicant #2 is waiting for review. https://bawwab.example.ts.net/applications/2");
  });

  it("the settings page checks the alert URL", async () => {
    const t = setup();
    const web = t.web();
    expect((await web.request("/settings/alerts", { method: "POST", headers: SAME, body: "alert_url=javascript:alert(1)" })).status).toBe(400);
    expect((await web.request("/settings/alerts", { method: "POST", headers: SAME, body: "alert_url=https%3A%2F%2Fntfy.sh%2Fx&notify_review=1" })).status).toBe(303);
    expect(t.settings.alertUrl()).toBe("https://ntfy.sh/x");
    expect(t.settings.notifyAdminOnReview()).toBe(true);
  });
});

describe("export", () => {
  it("downloads the blacklist as CSV and JSON, and the settings as JSON (user only)", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "=spam", null);
    t.repo.addBlacklist("andrew_id", "badone", null, GROUP);
    const web = t.web();
    const csv = await web.request("/export/blacklist.csv");
    expect(csv.headers.get("content-disposition")).toMatch(/attachment; filename="bawwab-blacklist-\d{4}-\d\d-\d\d\.csv"/);
    const text = await csv.text();
    expect(text).toContain("kind,value,group_jid,reason,added_at");
    expect(text).toContain("phone,97411111111,,'=spam,");
    const json = JSON.parse(await (await web.request("/export/blacklist.json")).text());
    expect(json.entries).toHaveLength(2);
    const settings = JSON.parse(await (await web.request("/export/settings.json")).text());
    expect(settings).toMatchObject({ format: "bawwab-settings", version: 2, agentMayReject: false });
    expect(settings.groups[0]).toMatchObject({ jid: GROUP, enabled: true, name: "Test Group" });
    expect((await t.web("agent").request("/export/settings.json")).status).toBe(403);
  });

  it("warns before the decisions CSV, which never includes messages", async () => {
    const t = setup();
    const web = t.web();
    expect((await web.request("/export/decisions.csv")).status).toBe(303); // goes to the warning first
    expect(await (await web.request("/export/decisions")).text()).toContain("This file holds personal data");
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.flush();
    await t.reply("Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027\nmy secret story", "1@lid");
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.decide(1, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t.runDecisions();
    // A link can't start it (only the warning page's form, from the dashboard itself).
    expect((await web.request("/export/decisions.csv?ok=1")).status).toBe(303);
    expect((await web.request("/export/decisions.csv", { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    const csv = await (await web.request("/export/decisions.csv", { method: "POST", headers: { "sec-fetch-site": "same-origin" } })).text();
    expect(csv).toContain("1,120363000000000000@g.us,Test Group,APPROVED");
    expect(csv).toContain("Ahmed Ali,aali,2027");
    expect(csv).not.toContain("secret story");
  });
});

describe("import", () => {
  async function upload(t: ReturnType<typeof setup>, name: string, content: string) {
    const form = new FormData();
    form.set("file", new File([content], name));
    return t.web().request("/import", { method: "POST", headers: { "sec-fetch-site": "same-origin" }, body: form });
  }

  it("previews a blacklist CSV (new, duplicates, invalid lines), then imports on confirm", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "old", null);
    const csv = "kind,value,group_jid,reason,added_at\r\nphone,97411111111,,dup,x\r\nandrew_id,newone,,spam,x\r\nphone,abc,,bad,x\r\nandrew_id,'=evil1,,,x\r\n";
    const res = await upload(t, "blacklist.csv", csv);
    const page = await res.text();
    expect(page).toContain("1 new blacklist entry will be added. 1 already on the blacklist will be skipped.");
    expect(page).toContain("Line 4: not a valid phone number");
    expect(page).toContain("Line 5: not a valid ID");
    expect(t.repo.listBlacklist()).toHaveLength(1); // nothing yet
    const id = /action="\/import\/(\d+)\/apply"/.exec(page)![1];
    const done = await t.web().request(`/import/${id}/apply`, { method: "POST", headers: SAME });
    expect(await done.text()).toContain("Imported: 1 blacklist entry added.");
    expect(t.repo.listBlacklist().map((e) => e.value).sort()).toEqual(["97411111111", "newone"]);
    expect((await t.web().request(`/import/${id}/apply`, { method: "POST", headers: SAME })).status).toBe(409); // only once
  });

  it("moves settings to a new server: export on one, import on another", async () => {
    const a = setup();
    const g = a.settings.groups.get(GROUP)!;
    a.settings.groups.save(GROUP, { name: "Old Server Group", texts: { ...g.texts, approved: { on: true, text: "Welcome to {GROUP_NAME}" } } });
    a.settings.setTiming({
      ...a.settings.timing(),
      maxPerDay: 33,
      quietHours: { start: "22:00", end: "07:30" },
      decisionDelayMin: { min: 60, max: 300 },
      afterConnectMin: { min: 30, max: 90 },
      openersPerDay: 7,
    });
    const exported = await (await a.web().request("/export/settings.json")).text();

    const b = setup({ env: { GROUP_JID: "", GROUP_NAME: "" } });
    const page = await (await upload(b, "settings.json", exported)).text();
    expect(page).toContain("1 new group(s)");
    expect(page).toContain("Timing: replaced");
    const id = /action="\/import\/(\d+)\/apply"/.exec(page)![1];
    await b.web().request(`/import/${id}/apply`, { method: "POST", headers: SAME });
    expect(b.settings.groups.get(GROUP)).toMatchObject({ enabled: true, name: "Old Server Group", texts: { approved: { on: true, text: "Welcome to {GROUP_NAME}" } } });
    expect(b.settings.timing()).toMatchObject({
      maxPerDay: 33,
      // The newer settings come across too, not only the first few.
      quietHours: { start: "22:00", end: "07:30" },
      decisionDelayMin: { min: 60, max: 300 },
      afterConnectMin: { min: 30, max: 90 },
      openersPerDay: 7,
    });
  });

  it("imports an old settings file that still has the intro delay and reminders", () => {
    const old = JSON.stringify({
      format: "bawwab-settings",
      version: 2,
      groups: [],
      timing: { introDelaySec: { min: 20, max: 90 }, quietMin: { min: 2, max: 4 }, gapSec: { min: 20, max: 90 }, reminderAfterHours: 40, reminderCount: 3, replyDeadlineHours: 72, maxPerDay: 50 },
    });
    const r = parseImportFile(old);
    expect(r.kind).toBe("settings");
    if (r.kind !== "settings") return;
    expect(r.skipped).toEqual([]);
    expect(r.settings.timing).toMatchObject({ maxPerDay: 50, replyDeadlineHours: 72, quietHours: { start: "23:00", end: "08:00" } });
  });

  it("refuses files that aren't Bawwab exports, and the AI agent", async () => {
    const t = setup();
    expect(await (await upload(t, "x.json", '{"hello":1}')).text()).toContain("not a Bawwab blacklist or settings export");
    expect(await (await upload(t, "x.csv", "name,phone\nA,1")).text()).toContain("must start with the header line");
    expect(parseImportFile("").kind).toBe("error");
    const form = new FormData();
    form.set("file", new File(["kind,value\nphone,97411111111"], "b.csv"));
    expect((await t.web("agent").request("/import", { method: "POST", headers: { "sec-fetch-site": "same-origin" }, body: form })).status).toBe(403);
  });
});
