import { describe, expect, it } from "vitest";
import { directoryUrl, isSameOrigin, createApp } from "../src/web/server.ts";
import { GROUP, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };

async function withApplication(reply = "Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027", env: Record<string, string> = {}) {
  const t = setup({ env });
  t.wa.pending.push({ jid: LID, altJid: PN });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
  await t.bot.handleText({ fromJid: LID, text: reply });
  const app = createApp({ repo: t.repo, bot: t.bot, wa: t.wa, settings: t.settings, config: t.config, logger: t.logger });
  const id = t.repo.listApplications()[0]!.id;
  const post = (path: string, form: Record<string, string>, headers: Record<string, string> = SAME) =>
    app.request(path, { method: "POST", headers, body: new URLSearchParams(form).toString() });
  return { t, app, id, post };
}

describe("CSRF check", () => {
  it("accepts same-origin, refuses cross-site", () => {
    expect(isSameOrigin({ secFetchSite: "same-origin" })).toBe(true);
    expect(isSameOrigin({ secFetchSite: "cross-site", origin: "https://bawwab.ts.net", host: "bawwab.ts.net" })).toBe(false);
    expect(isSameOrigin({ secFetchSite: "same-site" })).toBe(false);
  });

  it("falls back to Origin vs Host, and refuses when both are missing", () => {
    expect(isSameOrigin({ origin: "https://bawwab.ts.net", host: "bawwab.ts.net" })).toBe(true);
    expect(isSameOrigin({ origin: "https://evil.example", host: "bawwab.ts.net" })).toBe(false);
    expect(isSameOrigin({ origin: "null", host: "bawwab.ts.net" })).toBe(false);
    expect(isSameOrigin({})).toBe(false);
  });

  it("refuses a POST with a foreign Origin (like curl from another site) and changes nothing", async () => {
    const { t, id, post } = await withApplication();
    const res = await post(`/applications/${id}/action`, { action: "approve", actor: "mo" }, {
      origin: "https://evil.example",
      host: "127.0.0.1:8080",
      "content-type": "application/x-www-form-urlencoded",
    });
    expect(res.status).toBe(403);
    expect(t.repo.getApplication(id)?.state).toBe("NEEDS_REVIEW");
    expect(t.wa.updates).toHaveLength(0);
  });
});

describe("pages", () => {
  it("home shows counts and the Needs review tab by default", async () => {
    const { app } = await withApplication();
    const res = await app.request("/");
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("<caption>Counts per state</caption>");
    expect(body).toContain('aria-current="page">Needs review (1)');
    expect(body).toContain("Ahmed Ali");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("application page shows fields, untrusted box, history and labeled buttons", async () => {
    const { app, id } = await withApplication(undefined, { DIRECTORY_LOOKUP_URL: "https://directory.example.edu/search?q={ANDREW_ID}" });
    const body = await (await app.request(`/applications/${id}`)).text();
    expect(body).toContain("Applicant's message (untrusted)");
    expect(body).toContain('<label for="actor">Acting as</label>');
    expect(body).toContain(">Approve Ahmed Ali (aali)</button>");
    expect(body).toContain(">Reject Ahmed Ali (aali)</button>");
    expect(body).toContain(">Reject and blacklist Ahmed Ali (aali)</button>");
    expect(body).toContain(">Flag Ahmed Ali (aali) for Mo</button>");
    expect(body).toContain('href="https://directory.example.edu/search?q=aali"');
    expect(body).toContain("<strong>replied</strong> by bot");
  });

  it("shows a <script> reply as plain text", async () => {
    const evil = 'Name: <script>alert("x")</script>\nAndrew ID: aali\nGraduation year: 2027\n<img src=x onerror=alert(1)>';
    const { app, id } = await withApplication(evil);
    const body = await (await app.request(`/applications/${id}`)).text();
    expect(body).not.toContain("<script>alert");
    expect(body).not.toContain("<img src=x");
    expect(body).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    const list = await (await app.request("/")).text();
    expect(list).not.toContain("<script>alert");
  });

  it("returns 404 for unknown applications", async () => {
    const { app } = await withApplication();
    expect((await app.request("/applications/999")).status).toBe(404);
    expect((await app.request("/applications/abc")).status).toBe(404);
  });

  it("never uses browser dialogs or scripts", async () => {
    const { app, id } = await withApplication();
    for (const path of ["/", `/applications/${id}`, `/applications/${id}/confirm?action=approve&actor=mo`, "/blacklist"]) {
      const body = await (await app.request(path)).text();
      expect(body).not.toMatch(/<script|alert\(|confirm\(|prompt\(|onclick/i);
    }
  });
});

describe("actions", () => {
  it("each button goes to a confirm page with one Confirm button that POSTs", async () => {
    const { app, id } = await withApplication();
    const res = await app.request(`/applications/${id}/confirm?action=approve&actor=claude&note=Directory%20match`);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain('<form method="post" action="/applications/1/action">');
    expect(body).toContain(">Confirm: Approve Ahmed Ali (aali)</button>");
    expect(body).toContain('name="note" value="Directory match"');
    expect(body).toContain("<dd>Claude</dd>");
  });

  it("asks for 'Acting as' before confirming", async () => {
    const { app, id } = await withApplication();
    const res = await app.request(`/applications/${id}/confirm?action=approve&actor=`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Acting as");
  });

  it("approve: calls WhatsApp, moves to APPROVED, logs actor and note", async () => {
    const { t, id, post } = await withApplication();
    const res = await post(`/applications/${id}/action`, { action: "approve", actor: "claude", note: "Directory: Ahmed Ali, Junior. Match." });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/applications/${id}?done=approve`);
    expect(t.wa.updates.at(-1)).toEqual({ groupJid: GROUP, requesterJid: LID, action: "approve" });
    expect(t.wa.members).toEqual([{ jid: LID, altJid: PN }]);
    const app = t.repo.getApplication(id)!;
    expect(app).toMatchObject({ state: "APPROVED", decidedBy: "claude", note: "Directory: Ahmed Ali, Junior. Match." });
    expect(t.repo.listEvents(id).at(-1)).toMatchObject({ actor: "claude", action: "approved", detail: "Directory: Ahmed Ali, Junior. Match." });
  });

  it("flag: moves to FLAGGED without touching WhatsApp", async () => {
    const { t, id, post } = await withApplication();
    const res = await post(`/applications/${id}/action`, { action: "flag", actor: "claude", note: "Not found in directory." });
    expect(res.status).toBe(303);
    expect(t.repo.getApplication(id)).toMatchObject({ state: "FLAGGED", note: "Not found in directory." });
    expect(t.wa.updates).toHaveLength(0);
  });

  it("reject and blacklist: rejects and blacklists phone and Andrew ID", async () => {
    const { t, id, post } = await withApplication();
    await post(`/applications/${id}/action`, { action: "reject_blacklist", actor: "mo", note: "fake account" });
    expect(t.repo.getApplication(id)?.state).toBe("REJECTED");
    expect(t.repo.listBlacklist().map((e) => [e.kind, e.value]).sort()).toEqual([
      ["andrew_id", "aali"],
      ["phone", "97411111111"],
    ]);
  });

  it("shows WhatsApp errors in plain words and changes nothing", async () => {
    const { t, id, post } = await withApplication();
    t.wa.queuedResults.push({ ok: false, gone: false, error: "not-authorized" });
    const res = await post(`/applications/${id}/action`, { action: "approve", actor: "mo" });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("WhatsApp refused to approve: not-authorized. Nothing was changed.");
    expect(t.repo.getApplication(id)?.state).toBe("NEEDS_REVIEW");
  });

  it("shows 'request gone' and marks CANCELLED", async () => {
    const { t, id, post } = await withApplication();
    t.wa.pending = [];
    const res = await post(`/applications/${id}/action`, { action: "approve", actor: "mo" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("no longer exists");
    expect(t.repo.getApplication(id)?.state).toBe("CANCELLED");
  });

  it("refuses actions that the state does not allow", async () => {
    const { t, id, post } = await withApplication();
    await post(`/applications/${id}/action`, { action: "approve", actor: "mo" });
    const res = await post(`/applications/${id}/action`, { action: "reject", actor: "mo" });
    expect(res.status).toBe(409);
    expect(t.repo.getApplication(id)?.state).toBe("APPROVED");
  });

  it("refuses actors other than Mo and Claude", async () => {
    const { t, id, post } = await withApplication();
    const res = await post(`/applications/${id}/action`, { action: "approve", actor: "whatsapp" });
    expect(res.status).toBe(400);
    expect(t.repo.getApplication(id)?.state).toBe("NEEDS_REVIEW");
  });
});

describe("blacklist page", () => {
  it("adds an entry (normalized), lists it, and removes it via a confirm page", async () => {
    const { t, app, post } = await withApplication();
    const add = await post("/blacklist", { kind: "phone", value: "+974 5555-1234", reason: "spam", actor: "mo" });
    expect(add.status).toBe(303);
    const list = await (await app.request("/blacklist")).text();
    expect(list).toContain("+97455551234");
    const entry = t.repo.listBlacklist()[0]!;
    const confirm = await (await app.request(`/blacklist/${entry.id}/confirm-remove`)).text();
    expect(confirm).toContain(">Confirm: remove phone 97455551234 from the blacklist</button>");
    const remove = await post(`/blacklist/${entry.id}/remove`, { actor: "mo" });
    expect(remove.status).toBe(303);
    expect(t.repo.listBlacklist()).toHaveLength(0);
  });

  it("refuses invalid values", async () => {
    const { t, post } = await withApplication();
    const res = await post("/blacklist", { kind: "andrew_id", value: "not valid!", actor: "mo" });
    expect(res.status).toBe(400);
    expect(t.repo.listBlacklist()).toHaveLength(0);
  });

  it("refuses a cross-site remove", async () => {
    const { t, post } = await withApplication();
    t.repo.addBlacklist("phone", "97455551234", null);
    const id = t.repo.listBlacklist()[0]!.id;
    const res = await post(`/blacklist/${id}/remove`, { actor: "mo" }, { "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" });
    expect(res.status).toBe(403);
    expect(t.repo.listBlacklist()).toHaveLength(1);
  });
});

describe("directoryUrl", () => {
  it("fills in and encodes the Andrew ID", () => {
    expect(directoryUrl("https://d.example/?q={ANDREW_ID}", "aali")).toBe("https://d.example/?q=aali");
    expect(directoryUrl(undefined, "aali")).toBeUndefined();
    expect(directoryUrl("https://d.example/?q={ANDREW_ID}", null)).toBeUndefined();
  });
});
