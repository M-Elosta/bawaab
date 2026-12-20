// Fixes from the full dashboard test: settings sub-pages, group list, {DEADLINE},
// the Name field type, list columns, the application page, plain-words history.
import Database from "better-sqlite3";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/connection.ts";
import { DEFAULT_FORM, primaryValues, upgradeLegacyForm, validateFormFields } from "../src/core/form.ts";
import { cannotSwitchOn, filterGroups, groupLabels, shortGroupId } from "../src/core/grouplist.ts";
import { describeEvent, historyLines, type HistoryEvent } from "../src/core/history.ts";
import { parseImportFile } from "../src/core/importing.ts";
import { DEFAULT_TEXTS, formatDeadline, LEGACY_DEFAULT_TEXTS, renderText } from "../src/core/texts.ts";
import { advancedTimingChanged, deadlineDays, validateTiming } from "../src/core/timing.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const LID = "111111111111111@lid";
const GOOD = "Name: Sara Khan\nAndrew ID: skhan\nGraduation year: 2028";

async function reviewing(t = setup()) {
  t.wa.pending.push({ jid: LID });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
  await t.flush();
  await t.reply(GOOD);
  await t.flush();
  return { t, id: t.repo.listApplications()[0]!.id };
}

const post = (t: ReturnType<typeof setup>, path: string, form: Record<string, string>, role: "user" | "agent" = "user") =>
  t.web(role).request(path, { method: "POST", headers: SAME, body: new URLSearchParams(form).toString() });

// ── Groups ─────────────────────────────────────────────────────────────────

describe("group labels and search (pure)", () => {
  it("labels unnamed groups and duplicate names with the last 4 characters of the ID", () => {
    expect(shortGroupId("120363012345671234@g.us")).toBe("1234");
    const labels = groupLabels([
      { jid: "1200000000000001111@g.us", name: "" },
      { jid: "1200000000000002222@g.us", name: undefined },
      { jid: "1200000000000003333@g.us", name: "Study Group" },
      { jid: "1200000000000004444@g.us", name: "study group " },
      { jid: "1200000000000005555@g.us", name: "Unique" },
    ]);
    expect([...labels.values()]).toEqual(["(no name) …1111", "(no name) …2222", "Study Group …3333", "study group …4444", "Unique"]);
  });

  it("searches by every word, any case, and filters on bot is admin", () => {
    const rows = [
      { jid: "1@g.us", label: "CMU-Q Class of 2028", botIsAdmin: true },
      { jid: "2@g.us", label: "CMU-Q Football", botIsAdmin: false },
      { jid: "3@g.us", label: "Family", botIsAdmin: true },
    ];
    expect(filterGroups(rows, { q: "cmu", adminOnly: false }).map((r) => r.jid)).toEqual(["1@g.us", "2@g.us"]);
    expect(filterGroups(rows, { q: "cmu 2028", adminOnly: false }).map((r) => r.jid)).toEqual(["1@g.us"]);
    expect(filterGroups(rows, { q: "", adminOnly: true }).map((r) => r.jid)).toEqual(["1@g.us", "3@g.us"]);
  });

  it("says why a group can't be switched on", () => {
    const ok = { botIsAdmin: true, approvalRequired: true };
    expect(cannotSwitchOn({ connected: false, info: ok })).toBe("WhatsApp isn't connected");
    expect(cannotSwitchOn({ connected: true, info: undefined })).toBe("The bot is not in this group");
    expect(cannotSwitchOn({ connected: true, info: { ...ok, botIsAdmin: false } })).toBe("The bot isn't an admin");
    expect(cannotSwitchOn({ connected: true, info: { ...ok, approvalRequired: false } })).toBe("Approve new participants is off");
    expect(cannotSwitchOn({ connected: true, info: ok })).toBeUndefined();
  });
});

describe("Settings: Groups tab", () => {
  function many() {
    const t = setup();
    t.wa.groups = [{ jid: GROUP, name: "Test Group", size: 40, botIsAdmin: true, approvalRequired: true }];
    for (let i = 0; i < 60; i++) {
      t.wa.groups.push({ jid: `12036300000000${String(1000 + i)}@g.us`, name: i < 2 ? "" : `Group ${i}`, size: 5, botIsAdmin: i % 2 === 0, approvalRequired: true });
    }
    return t;
  }

  it("shows screened groups first and the rest only after a search, at most 50", async () => {
    const t = many();
    const first = await (await t.web().request("/settings")).text();
    expect(first).toContain("Screened (1)");
    expect(first).toContain("Other groups (60)");
    expect(first).not.toContain("Group 10");
    const all = await (await t.web().request("/settings?search=1")).text();
    expect(all).toContain("Matches: showing 50 of 60");
    expect(all).toContain("(no name) …1000");
    const admins = await (await t.web().request("/settings?admin=1")).text();
    expect(admins).toContain("Matches (30)");
    const one = await (await t.web().request("/settings?q=group+17")).text();
    expect(one).toContain("Matches (1)");
    expect(one).toContain('value="group 17"');
  });

  it("disables Switch on when WhatsApp is offline, and the server refuses it", async () => {
    const t = setup();
    t.settings.groups.save("120363111111111111@g.us", { enabled: false, name: "Old Group" });
    t.wa.connected = false;
    const page = await (await t.web().request("/settings?search=1")).text();
    expect(page).toContain("Can't switch on: WhatsApp isn&#39;t connected.");
    const res = await post(t, "/settings/groups/toggle", { jid: "120363111111111111@g.us", enable: "1" });
    expect(res.status).toBe(400);
    expect(t.settings.groups.isEnabled("120363111111111111@g.us")).toBe(false);
    // Switching off always works.
    expect((await post(t, "/settings/groups/toggle", { jid: GROUP, enable: "0" })).status).toBe(200);
    expect(t.settings.groups.isEnabled(GROUP)).toBe(false);
  });

  it("every settings page has the same tabs, and the agent can open none of them", async () => {
    const t = setup();
    for (const path of ["/settings", "/settings/timing", "/settings/alerts", "/settings/agent", "/whatsapp", "/export"]) {
      const body = await (await t.web().request(path)).text();
      expect(body, path).toContain('<nav class="tabs" aria-label="Settings">');
      expect(body, path).toMatch(new RegExp(`href="${path}" aria-current="page"`));
      expect((await t.web("agent").request(path)).status, path).toBe(403);
    }
  });
});

// ── Messages and form fields ─────────────────────────────────────────────────

describe("{DEADLINE}", () => {
  it("formats the reply deadline", () => {
    expect(formatDeadline(72)).toBe("3 days");
    expect(formatDeadline(24)).toBe("1 day");
    expect(formatDeadline(36)).toBe("36 hours");
    expect(renderText("Closes in {DEADLINE}.", { groupName: "G", deadline: "2 days" })).toBe("Closes in 2 days.");
  });

  it("the default intro and reminder use {DEADLINE}; the reminder asks for a plain reply", () => {
    expect(DEFAULT_TEXTS.intro).toContain("within {DEADLINE}");
    expect(DEFAULT_TEXTS.intro).not.toContain("3 days");
    expect(DEFAULT_TEXTS.reminder).toContain("please reply with your details");
    expect(DEFAULT_TEXTS.reminder).toContain("{FORM}");
    expect(DEFAULT_TEXTS.reminder).not.toContain("copy the message above");
    expect(DEFAULT_TEXTS.reminder).not.toContain("3 days");
  });

  it("the sent intro follows the deadline setting", async () => {
    const t = setup();
    t.settings.setTiming({ ...t.settings.timing(), replyDeadlineHours: 48 });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleText({ fromJid: LID, text: "hi" }); // the intro (with the form) goes once they write
    expect(t.queued().find((m) => m.kind === "form")?.body).toContain("If we don't hear back within 2 days, your request will be closed.");
  });
});

describe("Name field type", () => {
  it("the Name field gives the name, not the first Text field", () => {
    const fields = [
      { id: "major", label: "Major", type: "text" as const },
      { id: "nm", label: "Your name", type: "name" as const },
    ];
    expect(primaryValues({ major: "CS", nm: "Sara" }, fields).name).toBe("Sara");
    expect(primaryValues({ major: "CS" }, [{ id: "major", label: "Major", type: "text" }]).name).toBeNull();
    expect(DEFAULT_FORM[0]).toMatchObject({ id: "name", type: "name" });
  });

  it("a form has at most one Name, Andrew ID and year field", () => {
    expect(validateFormFields([{ label: "Name", type: "name" }, { label: "Nickname", type: "name" }])).toEqual({ ok: false, error: "A form can have only one Name field." });
    expect(validateFormFields([{ label: "A", type: "andrew_id" }, { label: "B", type: "andrew_id" }])).toMatchObject({ ok: false });
    expect(validateFormFields([{ label: "Name", type: "name" }, { label: "Major", type: "text" }, { label: "Minor", type: "text" }])).toMatchObject({ ok: true });
  });

  it("old forms: the first Text field becomes the Name field", () => {
    expect(upgradeLegacyForm([{ id: "a", label: "Full name", type: "text" }, { id: "b", label: "Major", type: "text" }]).map((f) => f.type)).toEqual(["name", "text"]);
    expect(upgradeLegacyForm([{ id: "a", label: "Major", type: "text" }, { id: "b", label: "Name", type: "name" }]).map((f) => f.type)).toEqual(["text", "name"]);
  });

  it("an older settings file is upgraded on import", () => {
    const file = JSON.stringify({
      format: "bawwab-settings",
      version: 1,
      groups: [{ jid: GROUP, enabled: true, name: "G", form: [{ id: "n", label: "Full name", type: "text" }], texts: { ...DEFAULT_TEXTS, intro: LEGACY_DEFAULT_TEXTS.intro, reminder: LEGACY_DEFAULT_TEXTS.reminder } }],
    });
    const r = parseImportFile(file);
    expect(r.kind).toBe("settings");
    if (r.kind !== "settings") return;
    expect(r.settings.groups[0]!.form[0]!.type).toBe("name");
    expect(r.settings.groups[0]!.texts.intro).toBe(DEFAULT_TEXTS.intro);
    expect(r.settings.groups[0]!.texts.reminder).toBe(DEFAULT_TEXTS.reminder);
  });

  it("the form settings page explains each type in one line", async () => {
    const t = setup();
    const body = await (await t.web().request(`/settings/groups/${encodeURIComponent(GROUP)}`)).text();
    expect(body).toContain("Text: accepts anything");
    expect(body).toContain("Andrew ID: letters and digits only");
    expect(body).toContain("strips @andrew.cmu.edu".replace("strips", "Strips"));
    expect(body).toContain("rejects student ID numbers");
    expect(body).toContain("reads 2028, 28 or ٢٠٢٨");
    expect(body).toContain('<option value="name" selected>Name</option>');
  });
});

describe("the group's messages page", () => {
  it("shows the intro, received and form fields first, the other messages under More messages", async () => {
    const t = setup();
    const body = await (await t.web().request(`/settings/groups/${encodeURIComponent(GROUP)}`)).text();
    const at = (s: string) => body.indexOf(s);
    expect(at('id="intro"')).toBeLessThan(at('id="received"'));
    expect(at('id="received"')).toBeLessThan(at("<h2>Form fields</h2>"));
    expect(at("<h2>Form fields</h2>")).toBeLessThan(at("<summary>More messages"));
    for (const id of ["alsoReceived", "approved", "rejected", "expired"]) {
      expect(at(`id="${id}"`), id).toBeGreaterThan(at("<summary>More messages"));
      expect(body).toContain(`id="${id}" name="${id}"`);
    }
    expect(body).not.toContain('id="reminder"'); // reminders aren't sent
    expect(body).toContain('form="texts-form"');
    expect(body).toContain('{DEADLINE} is how long they have to reply (now "3 days"');
  });

  it("saving from the top form keeps the texts under More messages", async () => {
    const t = setup();
    const res = await post(t, `/settings/groups/${encodeURIComponent(GROUP)}`, {
      name: "Test Group", intro: "Hi {FORM}", received: "Got it", reminder: "Remind {DEADLINE}", alsoReceived: "Also", approved: "Yes", rejected: "No", expired: "Closed", expired_on: "1",
    });
    expect(res.status).toBe(303);
    expect(t.settings.groups.get(GROUP)!.texts).toMatchObject({ reminder: "Remind {DEADLINE}", expired: { on: true, text: "Closed" } });
  });
});

// ── Timing ─────────────────────────────────────────────────────────────────

describe("Settings: Timing tab", () => {
  it("days in, hours stored; advanced changes are noticed", () => {
    const base = { introDelaySec_min: "30", introDelaySec_max: "90", quietMin_min: "2", quietMin_max: "5", gapSec_min: "20", gapSec_max: "90", reminderAfterHours: "24", reminderCount: "1", maxPerDay: "60" };
    const r = validateTiming({ ...base, replyDeadlineDays: "4" });
    expect(r.ok && r.timing.replyDeadlineHours).toBe(96);
    expect(validateTiming({ ...base, replyDeadlineDays: "0" })).toMatchObject({ ok: false });
    expect(deadlineDays(72)).toBe(3);
    const d = (validateTiming({ ...base, replyDeadlineDays: "3" }) as { ok: true; timing: Parameters<typeof advancedTimingChanged>[0] }).timing;
    expect(advancedTimingChanged(d, d)).toBe(false);
    expect(advancedTimingChanged({ ...d, maxPerDay: 10 }, d)).toBe(false); // simple settings don't count
    expect(advancedTimingChanged({ ...d, gapSec: { min: 30, max: 90 } }, d)).toBe(true);
  });

  it("shows three simple settings in plain words, the rest under advanced", async () => {
    const t = setup();
    const body = await (await t.web().request("/settings/timing")).text();
    expect(body).toMatch(/Close requests after <input id="replyDeadlineDays"[^>]*value="3"[^>]*> days with no reply/);
    expect(body).not.toContain('id="reminderCount"'); // no reminders any more
    expect(body).toContain("No reminders: someone who hasn't written gets one short opener");
    expect(body).toMatch(/Send at most <input id="maxPerDay"[^>]*value="60"[^>]*> messages a day/);
    const adv = body.indexOf("<summary>Show advanced settings");
    for (const id of ["openerDelayMin_min", "quietMin_min", "gapSec_min", "readDelaySec_min", "warmup_enabled"]) expect(body.indexOf(`name="${id}"`), id).toBeGreaterThan(adv);
    expect(body).not.toContain("Advanced settings: changed");
  });

  it("saves, and the summary says when advanced settings were changed", async () => {
    const t = setup();
    const form = {
      replyDeadlineDays: "5", reminderCount: "2", maxPerDay: "40",
      introDelaySec_min: "30", introDelaySec_max: "90", quietMin_min: "2", quietMin_max: "5", gapSec_min: "45", gapSec_max: "90", reminderAfterHours: "24", warmup_enabled: "1",
    };
    const res = await post(t, "/settings/timing", form);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/settings/timing?done=timing");
    expect(t.settings.timing()).toMatchObject({ replyDeadlineHours: 120, maxPerDay: 40, gapSec: { min: 45, max: 90 } });
    expect(t.settings.timing()).not.toHaveProperty("reminderCount");
    const body = await (await t.web().request("/settings/timing")).text();
    expect(body).toContain('<span class="tag">Changed from the defaults</span>');
    // Turning the warm-up off also counts as an advanced change.
    const { warmup_enabled: _, ...withoutWarmup } = form;
    await post(t, "/settings/timing", { ...withoutWarmup, gapSec_min: "20" });
    expect(t.settings.warmupEnabled()).toBe(false);
    expect(await (await t.web().request("/settings/timing")).text()).toContain("Changed from the defaults");
  });
});

// ── Applications list ────────────────────────────────────────────────────────

describe("applications list", () => {
  it("the active tab is highlighted: the CSS is not HTML-escaped", async () => {
    const t = setup();
    const body = await (await t.web().request("/?tab=human")).text();
    expect(body).toContain('nav.tabs a[aria-current="page"] { background: var(--green);');
    expect(body).not.toContain("&quot;page&quot;");
    expect(body).toMatch(/<a href="\/\?tab=human" aria-current="page">Needs a human/);
  });

  it("shows Replied and Waiting since; the Done tab shows Decided", async () => {
    const { t, id } = await reviewing();
    const review = await (await t.web().request("/?tab=review")).text();
    expect(review).toContain('<th scope="col">Replied</th>');
    expect(review).toContain('<th scope="col">Waiting since</th>');
    const app = t.repo.getApplication(id)!;
    expect(app.stateSince).not.toBe(app.requestedAt); // moved to review later
    t.advance(HOUR);
    await t.bot.decide(id, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t.runDecisions();
    const done = await (await t.web().request("/?tab=done")).text();
    expect(done).toContain('<th scope="col">Decided</th>');
    expect(done).not.toContain("Waiting since");
    expect(done).toContain('<td data-label="How it ended">Approved by you</td>');
    expect(t.repo.getApplication(id)!.stateSince).toBe(t.repo.getApplication(id)!.decidedAt);
  });

  it("someone who hasn't replied shows No", async () => {
    const t = setup();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const body = await (await t.web().request("/?tab=waiting")).text();
    expect(body).toContain('<td data-label="Replied">No</td>');
  });
});

// ── Application page ─────────────────────────────────────────────────────────

describe("application page", () => {
  it("only the applicant's messages are marked untrusted; the bot's are plain", async () => {
    const { t, id } = await reviewing();
    const body = await (await t.web().request(`/applications/${id}`)).text();
    expect(body).toContain('<h2 id="conversation">Conversation</h2>');
    const thread = body.slice(body.indexOf('<ol class="thread">'), body.indexOf("</ol>", body.indexOf('<ol class="thread">')));
    const items = thread.split("<li ").slice(1);
    const bot = items.filter((li) => li.startsWith('class="out"'));
    const mine = items.filter((li) => li.startsWith('class="in"'));
    expect(bot.length).toBeGreaterThan(0);
    expect(mine.length).toBe(1);
    for (const li of bot) expect(li).not.toContain("⟦");
    expect(mine[0]).toMatch(/⟦[A-Z0-9]{10}⟧ start/);
    expect(mine[0]).toContain("Applicant (untrusted)");
    expect(body).toContain(".ut .mk { font-size: .65rem; color: #999;");
  });

  it("a closed application shows its fields read-only, and the server refuses edits", async () => {
    const { t, id } = await reviewing();
    await t.bot.decide(id, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t.runDecisions();
    const body = await (await t.web().request(`/applications/${id}`)).text();
    expect(body).not.toContain("Save fields");
    expect(body).not.toContain('name="f_name"');
    expect(body).toContain("its fields can't be changed");
    expect(body).toMatch(/<dt>Name<\/dt><dd><span class="ut">.*Sara Khan/);
    const res = await post(t, `/applications/${id}/fields`, { f_name: "Someone Else" });
    expect(res.status).toBe(409);
    expect(t.repo.getApplication(id)!.name).toBe("Sara Khan");
  });

  it("history is in plain words, with no state names", async () => {
    const { t, id } = await reviewing();
    await post(t, `/applications/${id}/action`, { action: "reject", note: "Not in the directory", send_message: "1", message_text: "Sorry" });
    await t.runDecisions();
    await t.flush();
    const body = await (await t.web().request(`/applications/${id}`)).text();
    const history = body.slice(body.indexOf('<ol class="history">'));
    for (const words of ["Join request received", "Opener sent", "Reply received", "Moved to review", "Rejected by User", "Rejection message sent"]) {
      expect(history, words).toContain(words);
    }
    expect(history).not.toMatch(/NEEDS_REVIEW|REJECTED|->|message message/);
  });
});

describe("history (pure)", () => {
  const ev = (action: string, detail: string | null = null, actor: HistoryEvent["actor"] = "bot", at = "2026-12-10T12:00:00.000Z"): HistoryEvent => ({ at, actor, action, detail });
  const clock = (iso: string) => iso.slice(11, 16);

  it("shows a queued message as scheduled only while it waits; then only as sent", () => {
    const waiting = historyLines([ev("requested"), ev("intro_queued", "Intro message queued")], [{ kind: "intro", sendAfter: "2026-12-10T15:42:00.000Z" }], clock);
    expect(waiting.map((l) => l.text)).toEqual(["Join request received", "Intro scheduled for 15:42"]);
    const sent = historyLines([ev("requested"), ev("intro_queued", "Intro message queued"), ev("message_sent", "intro message sent")], [], clock);
    expect(sent.map((l) => l.text)).toEqual(["Join request received", "Intro sent"]);
  });

  it("a message from the user: scheduled while waiting, then 'User sent a message'", () => {
    const queued = ev("message_queued", "A message from the user was queued", "user");
    expect(historyLines([queued], [{ kind: "message", sendAfter: "2026-12-10T09:05:00.000Z" }], clock).map((l) => l.text)).toEqual(["User wrote a message, scheduled for 09:05"]);
    expect(historyLines([queued, ev("message_sent", "message message sent")], [], clock).map((l) => l.text)).toEqual(["User sent a message"]);
  });

  it("decision messages and old events read naturally; state codes never show", () => {
    expect(describeEvent(ev("rejected", null, "agent"))?.text).toBe("Rejected by AI agent");
    expect(describeEvent(ev("approved", "NEEDS_REVIEW -> APPROVED", "user"))).toEqual({ at: "2026-12-10T12:00:00.000Z", text: "Approved by User" });
    expect(describeEvent(ev("message_sent", "rejected message sent"))?.text).toBe("Rejection message sent");
    expect(describeEvent(ev("message_dropped", "Did not send the reminder message: application is REJECTED"))?.text).toBe("Reminder not sent: the application was already rejected");
    expect(describeEvent(ev("needs_human", "Year doesn't match", "agent"))).toMatchObject({ text: 'Marked "Needs a human" by AI agent', detail: "Year doesn't match" });
    expect(describeEvent(ev("expired", "WAITING_REPLY -> EXPIRED"))?.text).toBe("Closed: no reply before the deadline");
    expect(describeEvent(ev("replied", "Quiet after their last message: 2 of 3 field(s) read from the messages"))).toMatchObject({ text: "Moved to review", detail: "2 of 3 fields read from their messages" });
    expect(describeEvent(ev("something_new", "was NEEDS_HUMAN"))).toMatchObject({ text: "Something new", detail: "was needs a human" });
  });
});

// ── Blacklist and status ────────────────────────────────────────────────────

describe("blacklist and status pages", () => {
  it("the blacklist page links to export and import, for the user only", async () => {
    const t = setup();
    const user = await (await t.web().request("/blacklist")).text();
    expect(user).toContain('href="/export/blacklist.csv"');
    expect(user).toContain('href="/export/blacklist.json"');
    expect(user).toContain('href="/export#import"');
    const agent = await (await t.web("agent").request("/blacklist")).text();
    expect(agent).not.toContain("/export/blacklist.csv");
  });

  it("status shows the warm-up while warming up", async () => {
    const t = setup();
    t.settings.startWarmup();
    t.advance(2 * 24 * HOUR);
    const body = await (await t.web().request("/status")).text();
    expect(body).toMatch(/<dt>Warm-up<\/dt><dd>day 3 of 14, today's cap \d+<\/dd>/);
    t.settings.setWarmupEnabled(false);
    expect(await (await t.web().request("/status")).text()).not.toContain("<dt>Warm-up</dt>");
  });
});

// ── Migration 006 ─────────────────────────────────────────────────────────────

describe("migration 006", () => {
  it("adds state_since, makes the first Text field a Name field, and moves old default texts to the new ones", () => {
    const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "db", "migrations");
    const dir = mkdtempSync(join(tmpdir(), "mig5-"));
    for (const f of ["001_init.sql", "002_accounts.sql", "003_conversations.sql", "004_groups.sql", "005_imports.sql"]) copyFileSync(join(migrations, f), join(dir, f));
    const db = new Database(":memory:");
    migrate(db, dir);
    const oldTexts = JSON.stringify({ ...DEFAULT_TEXTS, intro: LEGACY_DEFAULT_TEXTS.intro, reminder: LEGACY_DEFAULT_TEXTS.reminder });
    const editedTexts = JSON.stringify({ ...DEFAULT_TEXTS, intro: "My own intro {FORM}, 3 days", reminder: "My own reminder" });
    const insert = db.prepare("INSERT INTO groups (jid, enabled, name, form_json, texts_json, updated_at) VALUES (?, 1, ?, ?, ?, '2026-12-01T00:00:00.000Z')");
    insert.run("1@g.us", "Old defaults", '[{"id":"name","label":"Name","type":"text"},{"id":"major","label":"Major","type":"text"}]', oldTexts);
    insert.run("2@g.us", "Edited", '[{"id":"major","label":"Major","type":"text"}]', editedTexts);
    const app = db.prepare("INSERT INTO applications (group_jid, requester_jid, state, requested_at, decided_at) VALUES ('1@g.us', ?, ?, ?, ?)");
    app.run("a@lid", "WAITING_REPLY", "2026-12-01T10:00:00.000Z", null);
    app.run("b@lid", "NEEDS_REVIEW", "2026-12-01T10:00:00.000Z", null);
    app.run("c@lid", "APPROVED", "2026-12-01T10:00:00.000Z", "2026-12-03T10:00:00.000Z");
    db.prepare("INSERT INTO events (application_id, at, actor, action) VALUES (2, '2026-12-02T08:00:00.000Z', 'bot', 'replied')").run();

    migrate(db);
    const groups = db.prepare("SELECT jid, form_json, texts_json FROM groups ORDER BY jid").all() as { jid: string; form_json: string; texts_json: string }[];
    expect(JSON.parse(groups[0]!.form_json).map((f: { type: string }) => f.type)).toEqual(["name", "text"]);
    expect(JSON.parse(groups[0]!.texts_json)).toMatchObject({ intro: DEFAULT_TEXTS.intro, reminder: DEFAULT_TEXTS.reminder });
    expect(JSON.parse(groups[1]!.form_json)[0].type).toBe("name");
    expect(JSON.parse(groups[1]!.texts_json)).toMatchObject({ intro: "My own intro {FORM}, 3 days", reminder: "My own reminder" });
    expect(db.prepare("SELECT state_since FROM applications ORDER BY id").all()).toEqual([
      { state_since: "2026-12-01T10:00:00.000Z" },
      { state_since: "2026-12-02T08:00:00.000Z" },
      { state_since: "2026-12-03T10:00:00.000Z" },
    ]);
  });
});
