// After the bot goes offline and comes back, the top bar and Status say plainly
// what is happening: reconnecting, the wait after every connect, or waiting for
// Start sending after a new link.
import { describe, expect, it } from "vitest";
import { setup } from "./helpers.ts";

const status = async (t: ReturnType<typeof setup>) => (await t.web().request("/status")).text();

describe("reconnect states", () => {
  it("while reconnecting: the badge says so and Status explains nothing is lost, and looks again soon", async () => {
    const t = setup();
    t.wa.connected = false;
    t.wa.status = { state: "connecting", since: "2026-12-10T08:59:00.000Z" };
    const html = await status(t);
    expect(html).toContain(">Reconnecting</a>");
    expect(html).toContain("Reconnecting to WhatsApp.");
    expect(html).toContain("Nothing is lost");
    expect(html).toContain('<meta http-equiv="refresh" content="10;url=/status">');
  });

  it("back online: the wait after a connect shows its end time instead of a plain Bot running", async () => {
    const t = setup();
    t.protection.onConnected();
    const end = t.protection.allBlockedUntil()!;
    const at = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Qatar", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(end);
    const html = await status(t);
    expect(html).not.toContain(">Bot running</a>");
    expect(html).toContain(`>Sending from ${at}</a>`);
    expect(html).toContain(`Connected. Sending starts at about ${at}.`);
    expect(html).toContain("Nothing to do: it starts by itself.");
    expect(html).not.toContain('http-equiv="refresh"');
    // Once the wait is over, it's simply running.
    t.clock.now = new Date(end.getTime() + 1000);
    const later = await status(t);
    expect(later).toContain(">Bot running</a>");
    expect(later).toContain("Nothing needs you here.");
  });

  it("a new link: Press Start sending wins over the wait, and the button is at the top of Status", async () => {
    const t = setup();
    t.protection.onConnected();
    t.protection.onNewLink();
    const html = await status(t);
    expect(html).toContain(">Press Start sending</a>");
    expect(html).not.toContain("Sending starts at about");
    const top = html.slice(html.indexOf("Right now"), html.indexOf("Switches"));
    expect(top).toContain('action="/status/start"');
    expect(top).toContain("even of the same phone");
  });

  it("not linked or logged out: the badge says which, and Status points to the WhatsApp page", async () => {
    const t = setup();
    t.wa.connected = false;
    t.wa.status = { state: "logged_out", since: "2026-12-10T08:00:00.000Z", reason: "WhatsApp logged this device out." };
    const html = await status(t);
    expect(html).toContain(">Logged out</a>");
    expect(html).toContain('<a href="/whatsapp">Fix it on the WhatsApp page</a>');
  });

  it("the badge stays one short line on a phone: the logo and menu never shrink, the badge is cut short instead", async () => {
    const t = setup();
    const html = await status(t);
    expect(html).toContain("header .brand { flex: 0 0 auto; }");
    expect(html).toContain("details.menu { display: block; flex: 0 0 auto; }");
    expect(html).toMatch(/\.bot \{[^}]*text-overflow: ellipsis/);
  });
});
