import { describe, expect, it } from "vitest";
import { directoryUrl, isSameOrigin } from "../src/web/server.ts";
import { GROUP, setup } from "./helpers.ts";

const LID = "111111111111111@lid";
const PN = "97411111111@s.whatsapp.net";
const SAME = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };

async function withApplication(
  reply = "Name: Ahmed Ali\nAndrew ID: aali\nGraduation year: 2027",
  env: Record<string, string> = {},
  role: "user" | "agent" = "user",
) {
  const t = setup({ env });
  t.wa.pending.push({ jid: LID, altJid: PN });
  await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, phoneJid: PN, action: "created" });
  await t.bot.handleText({ fromJid: LID, text: reply });
  const app = t.web(role);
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
    const res = await post(`/applications/${id}/action`, { action: "approve", actor: "user" }, {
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
  it("home shows counts and the Needs review tab by default, with Applicant #N only", async () => {
    const { app } = await withApplication();
    const res = await app.request("/");
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("<caption>Counts per state</caption>");
    expect(body).toContain('aria-current="page">Needs review (1)');
    expect(body).toContain(">Applicant #1</a>");
    expect(body).not.toContain("Ahmed Ali"); // typed by the applicant: never in lists
    expect(body).not.toContain("aali");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("application page: facts first, then everything typed by the applicant inside the untrusted box", async () => {
    const { app, id } = await withApplication(undefined, { DIRECTORY_LOOKUP_URL: "https://directory.example.edu/search?q={ANDREW_ID}" });
    const body = await (await app.request(`/applications/${id}`)).text();
    const box = body.slice(body.indexOf('<section class="untrusted"'), body.indexOf("</section>"));
    const before = body.slice(0, body.indexOf('<section class="untrusted"'));
    expect(before).toContain("<title>(1) Applicant #1 · Bawwab</title>");
    expect(before).toContain("+97411111111");
    expect(before).not.toContain("Ahmed Ali");
    expect(box).toContain("Typed by the applicant (untrusted)");
    expect(box).toContain("Fields read from their message");
    expect(box).toContain("Ahmed Ali");
    expect(body.split("Ahmed Ali").length - 1).toBe(2); // the message and the field, both inside the box
    expect(body).toContain(">Approve</button>");
    expect(body).toContain(">Reject</button>");
    expect(body).toContain(">Reject and blacklist</button>");
    expect(body).toContain(">Needs a human</button>");
    expect(body).not.toContain("Acting as");
    expect(body).toContain('href="https://directory.example.edu/search?q=aali"');
    expect(body).toContain("<strong>replied</strong> by Bot");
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
  it("each button goes to a confirm page with one Confirm button that POSTs, naming only Applicant #N", async () => {
    const { app, id } = await withApplication();
    const res = await app.request(`/applications/${id}/confirm?action=approve&note=Directory%20match`);
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain('<form method="post" action="/applications/1/action">');
    expect(body).toContain("<h1>Confirm: Approve: Applicant #1</h1>");
    expect(body).toContain('name="note" value="Directory match"');
    expect(body).toContain("<dt>Signed in as</dt><dd>User</dd>");
    expect(body).not.toContain("Ahmed Ali");
  });

  it("approve: calls WhatsApp, moves to APPROVED, the actor comes from the login", async () => {
    const { t, id, post } = await withApplication(undefined, {}, "agent");
    const res = await post(`/applications/${id}/action`, { action: "approve", note: "Directory: listed as a junior. Match." });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/applications/${id}?done=approve`);
    expect(t.wa.updates.at(-1)).toEqual({ groupJid: GROUP, requesterJid: LID, action: "approve" });
    const app = t.repo.getApplication(id)!;
    expect(app).toMatchObject({ state: "APPROVED", decidedBy: "agent", note: "Directory: listed as a junior. Match." });
    expect(t.repo.listEvents(id).at(-1)).toMatchObject({ actor: "agent", action: "approved" });
  });

  it("the AI agent must write a note; the user need not", async () => {
    const a = await withApplication(undefined, {}, "agent");
    expect((await a.post(`/applications/${a.id}/action`, { action: "approve" })).status).toBe(400);
    expect(a.t.repo.getApplication(a.id)?.state).toBe("NEEDS_REVIEW");
    const u = await withApplication(undefined, {}, "user");
    expect((await u.post(`/applications/${u.id}/action`, { action: "approve" })).status).toBe(303);
  });

  it("needs a human: requires a reason, keeps it, touches nothing in WhatsApp", async () => {
    const { t, id, post } = await withApplication(undefined, {}, "agent");
    expect((await post(`/applications/${id}/action`, { action: "needs_human", note: "" })).status).toBe(400);
    const res = await post(`/applications/${id}/action`, { action: "needs_human", note: "Not found in directory." });
    expect(res.status).toBe(303);
    expect(t.repo.getApplication(id)).toMatchObject({ state: "NEEDS_HUMAN", humanReason: "Not found in directory." });
    expect(t.wa.updates).toHaveLength(0);
    const list = await (await t.web("user").request("/?tab=NEEDS_HUMAN")).text();
    expect(list).toContain("Needs a human: <span dir=\"auto\">Not found in directory.</span>");
  });

  it("the server refuses reject and blacklist for the AI agent, even if it posts directly", async () => {
    const { t, id, post } = await withApplication(undefined, {}, "agent");
    for (const action of ["reject", "reject_blacklist"]) {
      const res = await post(`/applications/${id}/action`, { action, note: "trying" });
      expect(res.status).toBe(403);
    }
    expect(t.repo.getApplication(id)?.state).toBe("NEEDS_REVIEW");
    expect(t.wa.updates).toHaveLength(0);
    const page = await (await t.web("agent").request(`/applications/${id}`)).text();
    expect(page).not.toContain(">Reject</button>");
  });

  it("'AI agent may reject' lets the agent reject, but never blacklist", async () => {
    const { t, id, post } = await withApplication(undefined, {}, "agent");
    t.repo.setMeta("agent_may_reject", "1");
    expect((await post(`/applications/${id}/action`, { action: "reject_blacklist", note: "x" })).status).toBe(403);
    expect((await post(`/applications/${id}/action`, { action: "reject", note: "Not a student." })).status).toBe(303);
    expect(t.repo.getApplication(id)).toMatchObject({ state: "REJECTED", decidedBy: "agent" });
  });

  it("reject and blacklist: rejects and blacklists phone and Andrew ID, without the ID in the history", async () => {
    const { t, id, post } = await withApplication();
    await post(`/applications/${id}/action`, { action: "reject_blacklist", note: "fake account" });
    expect(t.repo.getApplication(id)?.state).toBe("REJECTED");
    expect(t.repo.listBlacklist().map((e) => [e.kind, e.value]).sort()).toEqual([
      ["andrew_id", "aali"],
      ["phone", "97411111111"],
    ]);
    expect(t.repo.listEvents(id).some((e) => e.detail?.includes("aali"))).toBe(false);
  });

  it("anyone signed in can add a note, logged with their role", async () => {
    const { t, id, post } = await withApplication(undefined, {}, "agent");
    const res = await post(`/applications/${id}/note`, { note: "Checked the directory twice." });
    expect(res.status).toBe(303);
    expect(t.repo.getApplication(id)?.note).toBe("Checked the directory twice.");
    expect(t.repo.listEvents(id).at(-1)).toMatchObject({ actor: "agent", action: "note" });
  });

  it("shows WhatsApp errors in plain words and changes nothing", async () => {
    const { t, id, post } = await withApplication();
    t.wa.queuedResults.push({ ok: false, gone: false, error: "not-authorized" });
    const res = await post(`/applications/${id}/action`, { action: "approve" });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("WhatsApp refused to approve: not-authorized. Nothing was changed.");
    expect(t.repo.getApplication(id)?.state).toBe("NEEDS_REVIEW");
  });

  it("shows 'request gone' and marks CANCELLED", async () => {
    const { t, id, post } = await withApplication();
    t.wa.pending = [];
    const res = await post(`/applications/${id}/action`, { action: "approve" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("no longer exists");
    expect(t.repo.getApplication(id)?.state).toBe("CANCELLED");
  });

  it("refuses actions that the state does not allow", async () => {
    const { t, id, post } = await withApplication();
    await post(`/applications/${id}/action`, { action: "approve" });
    const res = await post(`/applications/${id}/action`, { action: "reject" });
    expect(res.status).toBe(409);
    expect(t.repo.getApplication(id)?.state).toBe("APPROVED");
  });
});

describe("blacklist page", () => {
  it("adds an entry (normalized), lists it, and removes it via a confirm page", async () => {
    const { t, app, post } = await withApplication();
    const add = await post("/blacklist", { kind: "phone", value: "+974 5555-1234", reason: "spam", actor: "user" });
    expect(add.status).toBe(303);
    const list = await (await app.request("/blacklist")).text();
    expect(list).toContain("+97455551234");
    const entry = t.repo.listBlacklist()[0]!;
    const confirm = await (await app.request(`/blacklist/${entry.id}/confirm-remove`)).text();
    expect(confirm).toContain(">Confirm: remove phone 97455551234 from the blacklist</button>");
    const remove = await post(`/blacklist/${entry.id}/remove`, { actor: "user" });
    expect(remove.status).toBe(303);
    expect(t.repo.listBlacklist()).toHaveLength(0);
  });

  it("refuses invalid values", async () => {
    const { t, post } = await withApplication();
    const res = await post("/blacklist", { kind: "andrew_id", value: "not valid!", actor: "user" });
    expect(res.status).toBe(400);
    expect(t.repo.listBlacklist()).toHaveLength(0);
  });

  it("refuses a cross-site remove", async () => {
    const { t, post } = await withApplication();
    t.repo.addBlacklist("phone", "97455551234", null);
    const id = t.repo.listBlacklist()[0]!.id;
    const res = await post(`/blacklist/${id}/remove`, { actor: "user" }, { "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" });
    expect(res.status).toBe(403);
    expect(t.repo.listBlacklist()).toHaveLength(1);
  });
});

describe("blacklist for the AI agent", () => {
  it("can view the list but not change it", async () => {
    const { t, post, app } = await withApplication(undefined, {}, "agent");
    t.repo.addBlacklist("phone", "97455551234", "spam");
    const page = await (await app.request("/blacklist")).text();
    expect(page).toContain("+97455551234");
    expect(page).not.toContain('action="/blacklist"');
    expect((await post("/blacklist", { kind: "phone", value: "97466667777" })).status).toBe(403);
    expect((await post(`/blacklist/${t.repo.listBlacklist()[0]!.id}/remove`, {})).status).toBe(403);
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
