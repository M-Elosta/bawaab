// The applications list: how each finished one ended (in plain words, with the
// bot's own rejections and blacklist ones marked), and the countdown on Waiting for reply.
import { describe, expect, it } from "vitest";
import { formatLeft, howItEnded, timeLeftText } from "../src/core/outcome.ts";
import { runDailyJob } from "../src/scheduler/daily.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const PN = "97411111111@s.whatsapp.net";

describe("how it ended, in plain words", () => {
  const ended = (state: string, decidedBy: string | null, actions: string[] = []) => howItEnded({ state, decidedBy } as never, actions, 72);

  it("names who decided and marks the bot's own rejections and the blacklist", () => {
    expect(ended("APPROVED", "user")).toEqual({ label: "Approved", text: "Approved by you", auto: false, blacklist: false });
    expect(ended("APPROVED", "agent").text).toBe("Approved by the AI agent");
    expect(ended("APPROVED", "whatsapp", ["approved_in_whatsapp"]).text).toBe("Approved by an admin inside WhatsApp");
    expect(ended("REJECTED", "user")).toEqual({ label: "Rejected", text: "Rejected by you", auto: false, blacklist: false });
    expect(ended("REJECTED", "bot", ["blacklisted"])).toEqual({ label: "Rejected: on the blacklist", text: "Auto-rejected: on the blacklist", auto: true, blacklist: true });
    expect(ended("REJECTED", "user", ["rejected_and_blacklisted"])).toEqual({ label: "Rejected and blacklisted", text: "Rejected by you, and added to the blacklist", auto: false, blacklist: true });
    expect(ended("EXPIRED", "bot")).toEqual({ label: "Timed out", text: "Timed out: no reply within 3 days, so the bot rejected it", auto: true, blacklist: false });
  });

  it("explains Cancelled: withdrawn by them, or handled in WhatsApp", () => {
    expect(ended("CANCELLED", "whatsapp", ["withdrawn"])).toEqual({ label: "Withdrawn", text: "Withdrawn: they removed their join request themselves", auto: false, blacklist: false });
    expect(ended("CANCELLED", "whatsapp", ["handled_in_whatsapp"]).label).toBe("Handled in WhatsApp");
    expect(ended("CANCELLED", "bot", ["request_gone"]).label).toBe("Request gone");
    expect(ended("CANCELLED", "whatsapp", ["handled_in_whatsapp"]).text).toContain("Handled inside WhatsApp, not by the bot");
    expect(ended("CANCELLED", "bot", ["request_gone"]).text).toContain("already gone from WhatsApp");
  });
});

describe("the Done list", () => {
  it("shows a blacklisted request as auto-rejected, on the blacklist", async () => {
    const t = setup();
    t.repo.addBlacklist("phone", "97411111111", "spam");
    t.wa.pending.push({ jid: "1@lid", altJid: PN });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", phoneJid: PN, action: "created" });
    const page = await (await t.web().request("/?tab=done")).text();
    expect(page).toContain('<th scope="col">How it ended</th>');
    expect(page).toContain('<span class="tag">Auto-rejected</span> <span class="tag">Blacklist</span> Auto-rejected: on the blacklist');
    expect(page).toContain("<strong>Withdrawn</strong>: they removed their own join request");
  });

  it("marks a rejection by you that also blacklisted them, and a withdrawn request", async () => {
    const t = setup();
    t.wa.pending.push({ jid: "1@lid" }, { jid: "2@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "2@lid", action: "created" });
    const [first, second] = t.repo.listApplications().sort((a, b) => a.id - b.id);
    await t.bot.decide(first!.id, "reject", "REJECTED", { actor: "user", action: "rejected_and_blacklisted" });
    await t.runDecisions();
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "2@lid", action: "revoked" });
    const page = await (await t.web().request("/?tab=done")).text();
    expect(page).toContain('<span class="tag">Blacklist</span> Rejected by you, and added to the blacklist');
    expect(page).not.toContain('<span class="tag">Auto-rejected</span> <span class="tag">Blacklist</span> Rejected by you');
    expect(page).toContain("Withdrawn: they removed their join request themselves");
    expect(second).toBeDefined();

    // The applicant pages say how it ended, not just "Rejected" or "Cancelled".
    const gone = await (await t.web().request(`/applications/${second!.id}`)).text();
    expect(gone).toContain(`<h1>Applicant #${second!.id}: Withdrawn</h1>`);
    expect(gone).toContain('<dt>State</dt><dd><span class="pill closed">Withdrawn</span></dd>');
    expect(gone).toContain("<dt>How it ended</dt><dd>Withdrawn: they removed their join request themselves</dd>");
    const blacklisted = await (await t.web().request(`/applications/${first!.id}`)).text();
    expect(blacklisted).toContain(`<h1>Applicant #${first!.id}: Rejected and blacklisted</h1>`);
    expect(blacklisted).toContain("<dt>How it ended</dt><dd>Rejected by you, and added to the blacklist</dd>");
  });

  it("the Outcome filter uses plain words", async () => {
    const t = setup();
    const page = await (await t.web().request("/?tab=done")).text();
    expect(page).toContain(">Timed out: no reply</option>");
    expect(page).toContain(">Withdrawn, or handled in WhatsApp</option>");
  });

  it("shows a request closed for no reply as auto-rejected", async () => {
    const t = setup({ start: "2026-12-10T15:00:00.000Z" });
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" }, openerDelayMin: { min: 1, max: 1 } });
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.flush();
    t.advance(80 * HOUR);
    await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    await t.runDecisions();
    const page = await (await t.web().request("/?tab=done")).text();
    expect(page).toContain('<span class="tag">Auto-rejected</span> Timed out: no reply within 3 days, so the bot rejected it');
    const id = t.repo.listApplications()[0]!.id;
    const one = await (await t.web().request(`/applications/${id}`)).text();
    expect(one).toContain(`<h1>Applicant #${id}: Timed out</h1>`);
    expect(one).toContain("<dt>How it ended</dt><dd>Timed out: no reply within 3 days, so the bot rejected it</dd>");
  });

  it("an open application has no How it ended row", async () => {
    const t = setup();
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    const id = t.repo.listApplications()[0]!.id;
    const page = await (await t.web().request(`/applications/${id}`)).text();
    expect(page).toContain('<dt>State</dt><dd><span class="pill waiting">Waiting for reply</span></dd>');
    expect(page).not.toContain("How it ended");
  });
});

describe("the countdown on Waiting for reply", () => {
  it("days and hours left, counted from the first message", async () => {
    const t = setup({ start: "2026-12-10T15:00:00.000Z" });
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" }, openerDelayMin: { min: 1, max: 1 } });
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    let page = await (await t.web().request("/?tab=waiting")).text();
    expect(page).toContain('<th scope="col">Time left before it\'s closed</th>');
    expect(page).toContain("3 days once the first message goes out");
    await t.flush();
    t.advance(23 * HOUR);
    page = await (await t.web().request("/?tab=waiting")).text();
    expect(page).toContain('<td data-label="Time left">2 days 1 hour left</td>');
    expect(page).toContain("never right away");
  });

  it("once time is up and the bot closed it, says the rejection is waiting its random time", async () => {
    const t = setup({ start: "2026-12-10T15:00:00.000Z" });
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" }, openerDelayMin: { min: 1, max: 1 } });
    t.wa.pending.push({ jid: "1@lid" });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: "1@lid", action: "created" });
    await t.flush();
    t.advance(73 * HOUR);
    let page = await (await t.web().request("/?tab=waiting")).text();
    expect(page).toContain("Time&#39;s up: closed at the next morning check, then rejected after a random wait");
    await runDailyJob({ repo: t.repo, bot: t.bot, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger });
    // Decided, but not rejected right away: still listed, with about when.
    expect(t.repo.listApplications()[0]!.state).toBe("WAITING_REPLY");
    expect(t.wa.updates).toEqual([]);
    page = await (await t.web().request("/?tab=waiting")).text();
    expect(page).toContain("Time&#39;s up. Rejection waiting its random time, about ");
  });

  it("is paused while replies are switched off", () => {
    const app = { state: "WAITING_REPLY", openerSentAt: "2026-12-10T00:00:00Z", introSentAt: null, repliedAt: null } as never;
    expect(timeLeftText(app, new Date("2026-12-11T00:00:00Z"), 72, [], true)).toBe("Paused: replies are switched off");
    expect(timeLeftText(app, new Date("2026-12-11T00:00:00Z"), 72, [], false)).toBe("2 days left");
  });

  it("formats what's left", () => {
    expect(formatLeft(49.5)).toBe("2 days 1 hour");
    expect(formatLeft(5)).toBe("5 hours");
    expect(formatLeft(0.5)).toBe("30 minutes");
    expect(formatLeft(0.001)).toBe("1 minute");
  });
});
