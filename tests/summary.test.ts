// The Summary page: per-group counts of requests and how they ended, with how
// many of the rejected were blacklisted. Counts only, never applicant text.
import { describe, expect, it } from "vitest";
import { countApplications, summarize } from "../src/core/summary.ts";
import type { Ending } from "../src/core/outcome.ts";
import { GROUP, HOUR, setup } from "./helpers.ts";

const OTHER = "120363000000000009@g.us";
const end = (blacklist: boolean, auto: boolean): Ending => ({ label: "", text: "", blacklist, auto });
const app = (state: string, extra: Record<string, unknown> = {}) => ({
  app: { groupJid: GROUP, state, decidedBy: "user", requestedAt: "2026-12-10T09:00:00.000Z", decidedAt: "2026-12-10T13:00:00.000Z", ...extra } as never,
  ending: undefined as Ending | undefined,
});

describe("summary counts", () => {
  it("counts each ending, and which rejections were blacklisted", () => {
    const list = [
      app("APPROVED"),
      app("APPROVED", { decidedBy: "agent" }),
      app("APPROVED", { decidedBy: "whatsapp" }),
      { ...app("REJECTED"), ending: end(false, false) },
      { ...app("REJECTED"), ending: end(true, false) }, // rejected by you and added to the blacklist
      { ...app("REJECTED", { decidedBy: "bot" }), ending: end(true, true) }, // already on the blacklist
      app("EXPIRED", { decidedBy: "bot" }),
      app("CANCELLED"),
      app("NEEDS_REVIEW", { decidedAt: null }),
    ];
    expect(countApplications(list)).toEqual({
      requests: 9,
      approved: 3,
      approvedBy: { user: 1, agent: 1, whatsapp: 1 },
      rejected: 3,
      rejectedBlacklisted: 2,
      rejectedAutoBlacklist: 1,
      timedOut: 1,
      withdrawn: 1,
      open: 1,
      medianHoursToDecision: 4,
    });
  });

  it("splits by group, busiest first", () => {
    const { total, groups } = summarize([app("APPROVED"), app("APPROVED", { groupJid: OTHER }), app("REJECTED", { groupJid: OTHER })]);
    expect(total.requests).toBe(3);
    expect(groups.map((g) => [g.jid, g.requests])).toEqual([
      [OTHER, 2],
      [GROUP, 1],
    ]);
  });
});

describe("Summary page", () => {
  async function withHistory() {
    const t = setup();
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    for (const [i, name] of ["Ahmed Ali", "Sara Khan", "Omar Said"].entries()) {
      const jid = `${i + 1}@lid`;
      t.wa.pending.push({ jid });
      await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: jid, action: "created" });
      await t.reply(`Name: ${name}\nAndrew ID: user${i}\nGraduation year: 2028`, jid);
    }
    const [a, b, c] = t.repo.listApplications().map((x) => x.id).sort();
    await t.bot.decide(a!, "approve", "APPROVED", { actor: "user", action: "approved" });
    await t.bot.decide(b!, "reject", "REJECTED", { actor: "user", action: "rejected_and_blacklisted" });
    t.repo.addBlacklist("phone", "97411111111", "spam");
    await t.runDecisions();
    void c;
    return t;
  }

  it("shows the counts, including rejected and blacklisted, and no applicant text", async () => {
    const t = await withHistory();
    const body = await (await t.web("user").request("/summary")).text();
    expect(body).toContain('<span class="num">3</span><span class="what">Requests</span>');
    expect(body).toContain('<span class="num">1</span><span class="what">Approved</span>');
    expect(body).toContain('<span class="num">1</span><span class="what">Rejected <span class="extra">(1 blacklisted)</span></span>');
    expect(body).toContain('<span class="num">1</span><span class="what">Still open</span>');
    expect(body).toContain("Of the 1 rejected, <strong>1</strong> was blacklisted: 0 already on the blacklist when they asked, 1 added when they were rejected.");
    expect(body).toContain('<span class="num">1</span><span class="what">On the blacklist</span>');
    for (const typed of ["Ahmed", "Sara", "user0", "user1"]) expect(body).not.toContain(typed);
  });

  it("the AI agent can see it too; the period filter counts by when they asked", async () => {
    const t = await withHistory();
    expect((await t.web("agent").request("/summary")).status).toBe(200);
    t.advance(10 * 24 * HOUR);
    const week = await (await t.web("user").request("/summary?period=7d")).text();
    expect(week).toContain("No join requests in this period.");
    const month = await (await t.web("user").request("/summary?period=30d")).text();
    expect(month).toContain('<span class="num">3</span><span class="what">Requests</span>');
  });

  it("is in the top bar, and the phone menu has the same links", async () => {
    const t = setup();
    const body = await (await t.web("user").request("/summary")).text();
    expect(body).toContain('<a href="/summary" aria-current="page">Summary</a>');
    expect(body).toContain('<details class="menu">');
    expect(body.match(/>Summary<\/a>/g)).toHaveLength(2);
  });
});

describe("general wording", () => {
  it("an ID from any email address is cut to the part before the @", async () => {
    const { normalizeAndrewId } = await import("../src/core/parser.ts");
    expect(normalizeAndrewId("aali@andrew.cmu.edu")).toBe("aali");
    expect(normalizeAndrewId("Jdoe@company.example.org")).toBe("jdoe");
    expect(normalizeAndrewId("1234567")).toBeUndefined();
  });

  it("groups set up before keep the old wording; new groups get the general one", async () => {
    const { openDb } = await import("../src/db/connection.ts");
    const { Repo } = await import("../src/db/queries.ts");
    const { Groups } = await import("../src/groups.ts");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const repo = new Repo(openDb(":memory:"));
    const groups = new Groups(repo);
    // A group saved before migration 017, still on the built-in wording.
    repo.db.prepare("UPDATE groups SET texts_json = NULL, form_json = NULL").run();
    repo.db.prepare("INSERT INTO groups (jid, enabled, name, form_json, texts_json, updated_at) VALUES ('1@g.us', 1, 'Old', NULL, NULL, '2026-12-01T00:00:00Z')").run();
    repo.db.exec(readFileSync(join(import.meta.dirname, "../src/db/migrations/017_keep_old_wording.sql"), "utf8"));
    const old = groups.get("1@g.us")!;
    expect(old.texts.intro).toContain("To confirm you're a CMU student");
    expect(old.texts.openers[0]).toBe("Assalamu alaikum, saw your request to join {GROUP_NAME}");
    expect(old.form[1]!.label).toBe("Andrew ID (the part before @andrew.cmu.edu)");
    groups.save("2@g.us", { enabled: true, name: "New" });
    expect(groups.get("2@g.us")!.texts.intro).toContain("Before we let you in");
    expect(groups.get("2@g.us")!.form[1]!.label).toBe("ID (the part of your email before the @)");
  });
});
