import { describe, expect, it } from "vitest";
import { hashPassword, LoginLimiter, roleForPassword, safeNext, verifyPassword } from "../src/web/auth.ts";
import { AGENT_PASSWORD, setup, USER_PASSWORD } from "./helpers.ts";

const FORM = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };

function login(t: ReturnType<typeof setup>, password: string, next = "/") {
  return t.app.request("/login", { method: "POST", headers: FORM, body: new URLSearchParams({ password, next }).toString() });
}

describe("password hashes", () => {
  it("verify the right password only, with ':' separators and no '$'", () => {
    const h = hashPassword("a long password", { N: 1024, r: 8, p: 1 });
    expect(h).toMatch(/^scrypt:1024:8:1:/);
    expect(h).not.toContain("$");
    expect(verifyPassword("a long password", h)).toBe(true);
    expect(verifyPassword("a long passwore", h)).toBe(false);
    expect(verifyPassword("anything", "not-a-hash")).toBe(false);
  });

  it("tell the user and agent passwords apart", () => {
    const fast = { N: 1024, r: 8, p: 1 };
    const hashes = { user: hashPassword("user pass 1", fast), agent: hashPassword("agent pass 2", fast) };
    expect(roleForPassword("user pass 1", hashes)).toBe("user");
    expect(roleForPassword("agent pass 2", hashes)).toBe("agent");
    expect(roleForPassword("nope", hashes)).toBeUndefined();
    expect(roleForPassword("agent pass 2", { user: hashes.user })).toBeUndefined();
  });
});

describe("login required on every page", () => {
  it("redirects every page to /login when not signed in, keeping where you were going", async () => {
    const t = setup();
    const anon = t.web(null);
    for (const path of ["/", "/applications/1", "/blacklist", "/status", "/whatsapp", "/settings", "/whatsapp/pair"]) {
      const res = await anon.request(path);
      expect(res.status, path).toBe(303);
      expect(res.headers.get("location")).toBe(`/login?next=${encodeURIComponent(path)}`);
    }
    const post = await anon.request("/applications/1/action", { method: "POST", headers: FORM, body: "action=approve" });
    expect(post.status).toBe(303);
    expect(post.headers.get("location")).toContain("/login");
  });

  it("the login page is a normal HTML form, not a browser popup", async () => {
    const t = setup();
    const res = await t.web(null).request("/login");
    expect(res.status).toBe(200);
    expect(res.headers.get("www-authenticate")).toBeNull();
    const body = await res.text();
    expect(body).toContain('<form method="post" action="/login">');
    expect(body).toContain('type="password"');
    expect(body).not.toContain("Log out");
  });
});

describe("signing in and out", () => {
  it("sets a HttpOnly, SameSite=Strict, 7-day session cookie and stores only its hash", async () => {
    const t = setup();
    t.config; // config has both hashes
    const res = await login(t, USER_PASSWORD, "/status");
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/status");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/bawwab_session=[\w-]{20,}/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Max-Age=604800");
    const token = /bawwab_session=([\w-]+)/.exec(cookie)![1]!;
    const stored = t.repo.db.prepare("SELECT token_hash, role FROM sessions").all() as { token_hash: string; role: string }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]!.role).toBe("user");
    expect(stored[0]!.token_hash).not.toBe(token);
    const page = await t.app.request("/", { headers: { cookie: `bawwab_session=${token}` } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Signed in as User");
  });

  it("marks the cookie Secure in production", async () => {
    const t = setup();
    const { createApp } = await import("../src/web/server.ts");
    const app = createApp({ repo: t.repo, bot: t.bot, wa: t.wa, settings: t.settings, config: t.config, logger: t.logger });
    const res = await app.request("/login", { method: "POST", headers: FORM, body: new URLSearchParams({ password: USER_PASSWORD }).toString() });
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  it("the agent password signs in as the AI agent, who can't open user-only pages", async () => {
    const t = setup();
    const res = await login(t, AGENT_PASSWORD);
    const token = /bawwab_session=([\w-]+)/.exec(res.headers.get("set-cookie")!)![1]!;
    const headers = { cookie: `bawwab_session=${token}` };
    expect(await (await t.app.request("/", { headers })).text()).toContain("Signed in as AI agent");
    for (const path of ["/whatsapp", "/whatsapp/pair", "/settings", "/blacklist/1/confirm-remove"]) {
      expect((await t.app.request(path, { headers })).status, path).toBe(403);
    }
    const unlink = await t.app.request("/whatsapp/action", { method: "POST", headers: { ...headers, ...FORM }, body: "action=unlink" });
    expect(unlink.status).toBe(403);
    expect(t.wa.unlinkCalls).toBe(0);
    expect((await t.app.request("/status", { headers })).status).toBe(200);
  });

  it("refuses a wrong password", async () => {
    const t = setup();
    const res = await login(t, "wrong");
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.text()).toContain("Wrong password.");
  });

  it("after 5 wrong passwords, every login waits a minute (even the right one)", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) expect((await login(t, "wrong")).status).toBe(401);
    const blocked = await login(t, USER_PASSWORD);
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toContain("Too many wrong passwords. Wait 60 seconds");
    t.advance(61_000);
    expect((await login(t, USER_PASSWORD)).status).toBe(303);
  });

  it("log out ends the session for good", async () => {
    const t = setup();
    const res = await login(t, USER_PASSWORD);
    const token = /bawwab_session=([\w-]+)/.exec(res.headers.get("set-cookie")!)![1]!;
    const headers = { cookie: `bawwab_session=${token}` };
    const out = await t.app.request("/logout", { method: "POST", headers: { ...headers, ...FORM } });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/login");
    expect((await t.app.request("/", { headers })).status).toBe(303); // the old cookie no longer works
  });

  it("sessions expire after 7 days", async () => {
    const t = setup();
    const res = await login(t, USER_PASSWORD);
    const headers = { cookie: `bawwab_session=${/bawwab_session=([\w-]+)/.exec(res.headers.get("set-cookie")!)![1]}` };
    t.advance(7 * 86_400_000 - 60_000);
    expect((await t.app.request("/", { headers })).status).toBe(200);
    t.advance(120_000);
    expect((await t.app.request("/", { headers })).status).toBe(303);
  });

  it("refuses a cross-site login and never redirects off-site", async () => {
    const t = setup();
    const res = await t.app.request("/login", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ password: USER_PASSWORD }).toString(),
    });
    expect(res.status).toBe(403);
    expect(safeNext("//evil.example")).toBe("/");
    expect(safeNext("https://evil.example")).toBe("/");
    expect(safeNext("/applications/3?x=1")).toBe("/applications/3?x=1");
    expect((await login(t, USER_PASSWORD, "//evil.example")).headers.get("location")).toBe("/");
  });
});

describe("top bar", () => {
  it("shows the waiting badge, the role, Settings only for the user, and a non-link bot badge", async () => {
    const t = setup();
    t.repo.createApplication({ groupJid: "1@g.us", requesterJid: "1@lid", state: "WAITING_REPLY", actor: "bot" });
    const a = t.repo.createApplication({ groupJid: "1@g.us", requesterJid: "2@lid", state: "WAITING_REPLY", actor: "bot" });
    t.repo.transition(a.id, "NEEDS_REVIEW", { actor: "bot", action: "replied" });
    const user = await (await t.web("user").request("/status")).text();
    expect(user).toContain("<title>(1) Status · Bawwab</title>");
    expect(user).toContain('<span class="badge" aria-label="1 waiting for a decision">1</span>');
    expect(user).toContain('<a href="/settings">Settings</a>');
    expect(user).toContain('<span class="bot ok" role="status">Bot running</span>');
    expect(user).toContain('<form method="post" action="/logout"><button type="submit">Log out</button></form>');
    const agent = await (await t.web("agent").request("/status")).text();
    expect(agent).not.toContain('href="/settings"');
    expect(agent).toContain("Signed in as AI agent");
    t.wa.connected = false;
    t.wa.status = { state: "connecting", since: "2026-12-10T08:00:00.000Z" };
    expect(await (await t.web().request("/")).text()).toContain("Bot reconnecting");
    t.wa.status = { state: "logged_out", since: "2026-12-10T08:00:00.000Z" };
    expect(await (await t.web().request("/")).text()).toContain("Bot offline");
  });

  it("hides the badge at 0", async () => {
    const t = setup();
    const page = await (await t.web().request("/status")).text();
    expect(page).not.toContain('class="badge"');
    expect(page).toContain("<title>Status · Bawwab</title>");
  });
});

describe("LoginLimiter", () => {
  it("locks after the 5th failure and resets after a success", () => {
    let now = 0;
    const l = new LoginLimiter(() => now);
    for (let i = 0; i < 4; i++) l.fail();
    expect(l.waitMs()).toBe(0);
    l.succeed();
    for (let i = 0; i < 4; i++) l.fail();
    expect(l.waitMs()).toBe(0);
    l.fail();
    expect(l.waitMs()).toBe(60_000);
    now = 30_000;
    expect(l.waitMs()).toBe(30_000);
  });
});
