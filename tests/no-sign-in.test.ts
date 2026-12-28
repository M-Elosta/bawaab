import { describe, expect, it } from "vitest";
import { hostName, isAllowedHost, roleFromCookie } from "../src/web/auth.ts";
import { retiredKeysIn } from "../src/config.ts";
import { setup } from "./helpers.ts";

const FORM = { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" };
const URL_ = "https://bawwab.example.ts.net";

describe("no sign-in", () => {
  it("opens every page straight away, with full access, and old /login links go home", async () => {
    const t = setup();
    for (const path of ["/", "/status", "/summary", "/blacklist", "/settings", "/whatsapp", "/export"]) {
      const res = await t.app.request(path);
      expect(res.status, path).toBe(200);
    }
    const login = await t.app.request("/login?next=%2Fstatus");
    expect(login.status).toBe(303);
    expect(login.headers.get("location")).toBe("/");
    const page = await (await t.app.request("/")).text();
    expect(page).not.toContain("Log out");
    expect(page).not.toContain('type="password"');
    expect(page).not.toContain("AI agent view");
  });

  it("still refuses a POST from another website", async () => {
    const t = setup();
    const res = await t.app.request("/status/sending", { method: "POST", headers: { "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: "on=0" });
    expect(res.status).toBe(403);
    expect(t.protection.sendingOff()).toBe(false);
  });

  it("says which old .env lines can be deleted", () => {
    expect(retiredKeysIn({ USER_PASSWORD_HASH: "scrypt:1", AGENT_PASSWORD_HASH: " ", ADMIN_PHONE: "974" })).toEqual(["USER_PASSWORD_HASH"]);
    expect(retiredKeysIn({})).toEqual([]);
  });
});

describe("AI agent view", () => {
  it("switches a browser once, with a cookie the dashboard never removes", async () => {
    const t = setup();
    const page = await (await t.app.request("/agent-mode")).text();
    expect(page).toContain('<form method="post" action="/agent-mode">');
    const res = await t.app.request("/agent-mode", { method: "POST", headers: FORM });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/agent-mode/check");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^bawwab_agent=1;/);
    expect(cookie).toContain("HttpOnly");
    // Lax: kept when the agent follows a link from another site (Strict would drop it, and the page would open with full rights).
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain(`Max-Age=${400 * 86_400}`);
    const headers = { cookie: "bawwab_agent=1" };
    // The check page says it worked only if the browser really sent the cookie back.
    expect(await (await t.app.request("/agent-mode/check", { headers })).text()).toContain("This browser is now in the AI agent view");
    const dropped = await t.app.request("/agent-mode/check");
    expect(dropped.status).toBe(409);
    expect(await dropped.text()).toContain("still has full access");
    const home = await (await t.app.request("/", { headers })).text();
    expect(home).toContain("AI agent view");
    expect(home).not.toContain('href="/settings"');
    // No way back from inside the dashboard: /agent-mode itself is for the user only.
    expect((await t.app.request("/agent-mode", { headers })).status).toBe(403);
    expect((await t.app.request("/agent-mode", { method: "POST", headers: { ...headers, ...FORM } })).status).toBe(403);
    for (const path of ["/settings", "/whatsapp", "/export", "/import"]) expect((await t.app.request(path, { headers })).status, path).toBe(403);
  });

  it("any value of the cookie means the agent view (nothing to forge)", () => {
    expect(roleFromCookie(undefined)).toBe("user");
    expect(roleFromCookie("")).toBe("user");
    expect(roleFromCookie("1")).toBe("agent");
    expect(roleFromCookie("user")).toBe("agent");
  });

  it("the agent's actions keep their limits", async () => {
    const t = setup();
    const a = t.repo.createApplication({ groupJid: "1@g.us", requesterJid: "2@lid", state: "WAITING_REPLY", actor: "bot" });
    t.repo.transition(a.id, "NEEDS_REVIEW", { actor: "bot", action: "replied" });
    const res = await t.web("agent").request(`/applications/${a.id}/action`, { method: "POST", headers: FORM, body: new URLSearchParams({ action: "reject", note: "x" }).toString() });
    expect(res.status).toBe(403);
  });
});

describe("host check (DNS rebinding)", () => {
  it("answers to the dashboard's own name, Tailscale, local names and IP addresses", () => {
    for (const h of [
      "bawwab.example.ts.net",
      "BAWWAB.example.ts.net:443",
      "myserver.tail1234.ts.net",
      "myserver",
      "myserver:8080",
      "raspberrypi.local",
      "localhost:8080",
      "127.0.0.1:8080",
      "192.168.1.20",
      "100.101.102.103:8080",
      "[::1]:8080",
      "[fd7a:115c:a1e0::1]",
    ]) {
      expect(isAllowedHost(h, URL_), h).toBe(true);
    }
  });

  it("refuses any other name, so a rebinding website can't use the dashboard", () => {
    for (const h of [undefined, "", "evil.example", "evil.example:8080", "ts.net.evil.example", "bawwab.example.ts.net.evil.example", "a.b.c.ts.net", "999.1.1.1", "[::1"]) {
      expect(isAllowedHost(h, URL_), String(h)).toBe(false);
    }
    expect(isAllowedHost("dash.mydomain.com", "https://dash.mydomain.com:9443")).toBe(true);
    expect(hostName("[::1]:8080")).toBe("::1");
  });

  it("the dashboard refuses a request for another host name", async () => {
    const t = setup();
    const res = await t.app.request("http://evil.example/status", { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
    expect((await t.app.request("https://bawwab.example.ts.net/status", { headers: { host: "bawwab.example.ts.net" } })).status).toBe(200);
  });
});

describe("top bar", () => {
  it("shows the waiting badge, Settings only for the user, and the bot's state as a link to Status", async () => {
    const t = setup();
    t.repo.createApplication({ groupJid: "1@g.us", requesterJid: "1@lid", state: "WAITING_REPLY", actor: "bot" });
    const a = t.repo.createApplication({ groupJid: "1@g.us", requesterJid: "2@lid", state: "WAITING_REPLY", actor: "bot" });
    t.repo.transition(a.id, "NEEDS_REVIEW", { actor: "bot", action: "replied" });
    const user = await (await t.web("user").request("/status")).text();
    expect(user).toContain("<title>(1) Status · Bawwab</title>");
    expect(user).toContain('<span class="badge" aria-label="1 waiting for a decision">1</span>');
    expect(user).toContain('<a href="/settings">Settings</a>');
    expect(user).toContain('<a class="bot ok" href="/status" title="Bot running" aria-label="Bot running. Open Status">Bot running</a>');
    const agent = await (await t.web("agent").request("/status")).text();
    expect(agent).not.toContain('href="/settings"');
    expect(agent).toContain("AI agent view");
    t.wa.connected = false;
    t.wa.status = { state: "connecting", since: "2026-12-10T08:00:00.000Z" };
    expect(await (await t.web().request("/")).text()).toContain(">Reconnecting</a>");
    t.wa.status = { state: "logged_out", since: "2026-12-10T08:00:00.000Z" };
    expect(await (await t.web().request("/")).text()).toContain(">Logged out</a>");
    t.wa.status = { state: "waiting_for_link", since: "2026-12-10T08:00:00.000Z" };
    expect(await (await t.web().request("/")).text()).toContain(">Not linked</a>");
  });

  it("hides the badge at 0", async () => {
    const t = setup();
    const page = await (await t.web().request("/status")).text();
    expect(page).not.toContain('class="badge"');
    expect(page).toContain("<title>Status · Bawwab</title>");
  });
});
