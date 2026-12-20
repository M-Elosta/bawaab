import Database from "better-sqlite3";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_FORM, primaryValues, readConversation, readForm, redactNumbers, renderForm, validateFormFields } from "../src/core/form.ts";
import { parseStoredTiming, pick, validateTiming, type Timing } from "../src/core/timing.ts";
import { migrate } from "../src/db/connection.ts";
import { runDailyJob } from "../src/scheduler/daily.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const FORM_POST = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const GOOD = "Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027";

async function reviewing(t = setup(), text = GOOD) {
  t.wa.pending.push({ jid: LID });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
  await t.flush();
  await t.reply(text);
  return { t, id: t.repo.listApplications()[0]!.id };
}

describe("form fields (pure)", () => {
  const fields = [
    { id: "full_name", label: "Full name", type: "name" as const },
    { id: "major", label: "Major (as on your ID card)", type: "text" as const },
    { id: "aid", label: "Andrew ID", type: "andrew_id" as const },
    { id: "class", label: "Class of", type: "year" as const },
  ];

  it("reads replies using the current labels, with hints and type aliases", () => {
    const r = readForm("Full name: Sara Khan\nMajor: Information Systems\nandrew: skhan\nClass of: 2028", fields, 2026);
    expect(r.answers).toEqual({ full_name: "Sara Khan", major: "Information Systems", aid: "skhan", class: 2028 });
    expect(readForm("Grad year: 27\nID: skhan", fields, 2026).answers).toEqual({ class: 2027, aid: "skhan" });
  });

  it("renders {FORM} as one line per field", () => {
    expect(renderForm(fields)).toBe("Full name:\nMajor (as on your ID card):\nAndrew ID:\nClass of:");
    expect(renderForm(DEFAULT_FORM)).toBe("Name:\nAndrew ID (the part before @andrew.cmu.edu):\nGraduation year:");
  });

  it("rejects digits-only Andrew IDs and removes runs of 6+ digits", () => {
    expect(readForm("Andrew ID: 1002475325", fields, 2026).answers.aid).toBeUndefined();
    expect(redactNumbers("ID 1002475325 and ٥٥٥١٢٣٤٥, year 2027, a123456")).toBe("ID [number removed] and [number removed], year 2027, a123456");
  });

  it("later messages replace earlier answers; the Name field gives the name", () => {
    const answers = readConversation(["Andrew ID: one1", "Andrew ID: two2\nFull name: Sara"], fields, 2026);
    expect(answers).toEqual({ aid: "two2", full_name: "Sara" });
    expect(primaryValues(answers, fields)).toEqual({ name: "Sara", andrewId: "two2", gradYear: null });
  });

  it("validates the settings form: labels, types, duplicates, ids kept", () => {
    expect(validateFormFields([{ label: "", type: "text" }])).toEqual({ ok: false, error: "Keep at least one field." });
    expect(validateFormFields([{ label: "A: b", type: "text" }]).ok).toBe(false);
    expect(validateFormFields([{ label: "Name", type: "text" }, { label: "name", type: "year" }]).ok).toBe(false);
    expect(validateFormFields([{ label: "Name", type: "colour" }]).ok).toBe(false);
    const r = validateFormFields([{ id: "name", label: "Your name", type: "text" }, { label: "Major", type: "text" }]);
    expect(r).toEqual({ ok: true, fields: [{ id: "name", label: "Your name", type: "text" }, { id: "major", label: "Major", type: "text" }] });
  });
});

describe("timing (pure)", () => {
  const good = {
    introDelaySec_min: "20", introDelaySec_max: "90", quietMin_min: "2", quietMin_max: "4", gapSec_min: "20", gapSec_max: "90",
    reminderAfterHours: "24", reminderCount: "1", replyDeadlineHours: "72", maxPerDay: "60",
  };

  it("accepts the defaults and picks inside each range", () => {
    const r = validateTiming(good);
    expect(r.ok).toBe(true);
    const t = (r as { timing: Timing }).timing;
    expect(pick(t.quietMin, () => 0)).toBe(2);
    expect(pick(t.quietMin, () => 0.999)).toBe(4);
  });

  it("lists every problem: min above max, limits; old reminder fields are ignored", () => {
    const r = validateTiming({ ...good, gapSec_min: "100", gapSec_max: "50", reminderCount: "4", maxPerDay: "abc", reminderAfterHours: "40" });
    expect(r.ok).toBe(false);
    const errors = (r as { errors: string[] }).errors.join(" | ");
    expect(errors).toContain("Gap between outgoing messages (seconds): \"from\" can't be more than \"to\".");
    expect(errors).not.toContain("Reminders");
    expect(errors).toContain("Messages a day: enter a whole number.");
    expect(validateTiming({ ...good, reminderAfterHours: "36", reminderCount: "2" }).ok).toBe(true); // no reminders any more
  });

  it("keeps saved timing that still has old reminder values (they used to throw it all away)", () => {
    const d = (validateTiming(good) as { timing: Timing }).timing;
    const stored = JSON.stringify({ ...d, maxPerDay: 33, reminderAfterHours: 30, reminderCount: 3, replyDeadlineHours: 72 });
    expect(parseStoredTiming(stored, d).maxPerDay).toBe(33);
  });

  it("falls back to defaults for broken stored timing", () => {
    const d = (validateTiming(good) as { timing: Timing }).timing;
    expect(parseStoredTiming("not json", d)).toEqual(d);
    expect(parseStoredTiming(JSON.stringify({ ...d, maxPerDay: -5 }), d)).toEqual(d);
    expect(parseStoredTiming(JSON.stringify({ ...d, maxPerDay: 30 }), d).maxPerDay).toBe(30);
  });
});

describe("settings pages for timing and form fields", () => {
  it("the user saves timing; invalid timing shows every problem and saves nothing", async () => {
    const t = setup();
    const web = t.web("user");
    const page = await (await web.request("/settings/timing")).text();
    expect(page).toContain('name="quietMin_min" type="number" min="1" max="10080" value="2"');
    const bad = await web.request("/settings/timing", { method: "POST", headers: FORM_POST, body: "quietMin_min=5&quietMin_max=3" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain("Timing not saved.");
    expect(t.repo.getMeta("timing")).toBeUndefined();
    const body = new URLSearchParams({
      introDelaySec_min: "30", introDelaySec_max: "60", quietMin_min: "1", quietMin_max: "2", gapSec_min: "30", gapSec_max: "45",
      reminderAfterHours: "20", reminderCount: "3", replyDeadlineHours: "96", maxPerDay: "40",
    });
    expect((await web.request("/settings/timing", { method: "POST", headers: FORM_POST, body: body.toString() })).status).toBe(303);
    expect(t.settings.timing()).toMatchObject({ quietMin: { min: 1, max: 2 }, maxPerDay: 40 });
  });

  it("the user changes the form fields and the intro uses them", async () => {
    const t = setup();
    const body = new URLSearchParams({ count: "3", id_0: "name", label_0: "Full name", type_0: "text", id_1: "", label_1: "Major", type_1: "text", id_2: "andrew_id", label_2: "", type_2: "andrew_id" });
    const res = await t.web("user").request(`/settings/groups/${encodeURIComponent(GROUP)}/form`, { method: "POST", headers: FORM_POST, body: body.toString() });
    expect(res.status).toBe(303);
    expect(t.settings.groups.formFor(GROUP)).toEqual([{ id: "name", label: "Full name", type: "text" }, { id: "major", label: "Major", type: "text" }]);
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.bot.handleText({ fromJid: LID, text: "hi" }); // the intro (with the form) goes once they write
    expect(t.queued().find((m) => m.kind === "form")?.body).toContain("Full name:\nMajor:\n");
  });

  it("the AI agent can't change timing or the form", async () => {
    const t = setup();
    const res = await t.web("agent").request("/settings/timing", { method: "POST", headers: FORM_POST, body: "maxPerDay=999" });
    expect(res.status).toBe(403);
    expect(t.repo.getMeta("timing")).toBeUndefined();
  });
});

describe("editing applicant fields", () => {
  it("the user and the agent can fix fields; old -> new is kept inside the untrusted box only", async () => {
    const { t, id } = await reviewing();
    const res = await t.web("agent").request(`/applications/${id}/fields`, {
      method: "POST",
      headers: FORM_POST,
      body: new URLSearchParams({ f_name: "Ahmed Ali", f_andrew_id: "AAli2@andrew.cmu.edu", f_grad_year: "2028" }).toString(),
    });
    expect(res.status).toBe(303);
    expect(t.repo.getApplication(id)).toMatchObject({ andrewId: "aali2", gradYear: 2028, name: "Ahmed Ali" });
    expect(t.repo.getApplication(id)?.answerSources.andrew_id).toMatchObject({ from: "edit", actor: "agent" });
    expect(t.repo.listFieldEdits(id).map((e) => [e.fieldId, e.oldValue, e.newValue, e.actor])).toEqual([
      ["andrew_id", "aali", "aali2", "agent"],
      ["grad_year", "2027", "2028", "agent"],
    ]);
    const event = t.repo.listEvents(id).at(-1)!;
    expect(event).toMatchObject({ actor: "agent", action: "fields_edited" });
    expect(event.detail).not.toContain("aali");
    const page = await (await t.web("user").request(`/applications/${id}`)).text();
    const box = page.slice(page.indexOf('id="read-fields"'), page.indexOf('id="decide"'));
    expect(box).toMatch(/Andrew ID \(the part before @andrew\.cmu\.edu\) changed from <span class="ut">.*aali.*<\/span> to <span class="ut">.*aali2/s);
    expect(box).toContain("Source: edited by AI agent");
    expect(page.slice(page.indexOf('id="decide"'))).not.toContain("aali");
  });

  it("refuses an invalid Andrew ID and saves nothing; their messages can't be edited", async () => {
    const { t, id } = await reviewing();
    const res = await t.web("user").request(`/applications/${id}/fields`, { method: "POST", headers: FORM_POST, body: "f_name=Ahmed+Ali&f_andrew_id=1002475325&f_grad_year=2027" });
    expect(res.status).toBe(400);
    expect(t.repo.getApplication(id)?.andrewId).toBe("aali");
    const before = t.repo.listMessages(id);
    await t.web("user").request(`/applications/${id}/messages/1`, { method: "POST", headers: FORM_POST, body: "text=changed" });
    expect(t.repo.listMessages(id)).toEqual(before);
  });

  it("shows the conversation, applicant on one side and the bot on the other", async () => {
    const { t, id } = await reviewing();
    await t.flush();
    const page = await (await t.web().request(`/applications/${id}`)).text();
    expect(page).toContain('<li class="out">');
    expect(page).toContain('<li class="in">');
    expect(page).toMatch(/Applicant \(untrusted\), \d{1,2} [A-Z][a-z]{2} \d{4}, \d\d:\d\d/);
  });
});

describe("retention and reminders", () => {
  it("wipes the conversation and field edits with the rest", async () => {
    const { t, id } = await reviewing();
    await t.web().request(`/applications/${id}/fields`, { method: "POST", headers: FORM_POST, body: "f_name=X+Y&f_andrew_id=aali&f_grad_year=2027" });
    await t.bot.decide(id, "reject", "REJECTED", { actor: "user", action: "rejected" });
    await t.runDecisions();
    t.advance(31 * 24 * HOUR);
    expect(t.repo.wipeClosedBefore(new Date(t.clock.now.getTime() - 30 * 24 * HOUR).toISOString())).toBe(1);
    expect(t.repo.listMessages(id)).toEqual([]);
    expect(t.repo.listFieldEdits(id)).toEqual([]);
    expect(t.repo.getApplication(id)).toMatchObject({ answers: {}, answerSources: {}, name: null });
  });

  it("sends no reminders, whatever the old reminder setting says", async () => {
    const t = setup();
    const d = t.settings.timing();
    // An old saved timing that still has reminders turned on.
    t.repo.setMeta("timing", JSON.stringify({ ...d, reminderAfterHours: 20, reminderCount: 3, replyDeadlineHours: 100, quietHours: { start: "00:00", end: "00:00" } }));
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    await t.flush();
    const app = () => t.repo.listApplications()[0]!;
    const run = () => runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    for (const hours of [21, 41, 61, 90]) {
      t.setNow(new Date(new Date(app().openerSentAt!).getTime() + hours * HOUR).toISOString());
      await run();
      await t.flush();
      expect(app().reminderCount, `${hours}h`).toBe(0);
    }
    expect(t.wa.sent.filter((m) => m.to === LID)).toHaveLength(1); // only the opener
  });
});

describe("outbox gap", () => {
  it("waits a fresh random gap since the last message sent", async () => {
    const t = setup();
    // A warm message, then a cold one (cold messages have their own, longer gap; none sent yet).
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "1", applicationId: null });
    t.repo.enqueue({ kind: "intro", toJid: "b@s.whatsapp.net", body: "2", applicationId: null });
    t.advance(20 * 60_000); // past the warm delay (at most 20 minutes)
    await t.outbox.step(); // nothing sent before: no gap, only "typing..." (2 s minimum)
    expect(t.sleeps).toEqual([2_000]);
    t.advance(10_000);
    await t.outbox.step(); // gap 0.5 between 20 and 90 = 55 s, 10 s already passed; then typing
    expect(t.sleeps).toEqual([2_000, 45_000, 2_000]);
  });
});

describe("migration 003 on existing data", () => {
  it("moves the stored reply and sent messages into the conversation, and answers into the new column", () => {
    const migrations = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "db", "migrations");
    const dir = mkdtempSync(join(tmpdir(), "mig2-"));
    for (const f of ["001_init.sql", "002_accounts.sql"]) copyFileSync(join(migrations, f), join(dir, f));
    const db = new Database(":memory:");
    migrate(db, dir);
    db.exec(`
      INSERT INTO applications (id, group_jid, requester_jid, state, requested_at, replied_at, raw_reply, name, andrew_id, reminder_sent_at)
        VALUES (1, 'g@g.us', 'a@lid', 'NEEDS_REVIEW', '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z', 'Name: Ahmed', 'Ahmed', NULL, '2026-12-02T00:00:00.000Z');
      INSERT INTO outbox (kind, to_jid, body, application_id, created_at, sent_at) VALUES
        ('intro', 'a@lid', 'Assalamu alaikum', 1, 'x', '2026-12-01T00:01:00.000Z'),
        ('summary', 'admin', 'Bawwab: 1 new', NULL, 'x', '2026-12-01T02:00:00.000Z');
    `);
    expect(migrate(db)).toBeGreaterThanOrEqual(3);
    expect(db.prepare("SELECT direction, text FROM messages ORDER BY at").all()).toEqual([
      { direction: "out", text: "Assalamu alaikum" },
      { direction: "in", text: "Name: Ahmed" },
    ]);
    expect(db.prepare("SELECT answers, raw_reply, reminder_count FROM applications").get()).toEqual({ answers: '{"name":"Ahmed"}', raw_reply: null, reminder_count: 1 });
  });
});
