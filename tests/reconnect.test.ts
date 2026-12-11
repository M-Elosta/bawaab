import { describe, expect, it } from "vitest";
import { decideReconnect } from "../src/bot/reconnect.ts";
import { normalizeJid, phoneFromPnJid } from "../src/bot/whatsapp.ts";

describe("decideReconnect", () => {
  it("stops when logged out, replaced, forbidden or mismatched", () => {
    for (const code of [401, 440, 403, 411]) {
      expect(decideReconnect(code, 0).action).toBe("stop");
    }
  });

  it("tells the user to delete data/auth when logged out", () => {
    const d = decideReconnect(401, 0);
    expect(d.action === "stop" && d.reason).toContain("data/auth");
  });

  it("reconnects at once after the QR scan restart (515)", () => {
    expect(decideReconnect(515, 3)).toEqual({ action: "reconnect", delayMs: 0 });
  });

  it("backs off 2s, 4s, 8s ... up to 5 minutes for other errors", () => {
    expect(decideReconnect(408, 0)).toEqual({ action: "reconnect", delayMs: 2_000 });
    expect(decideReconnect(500, 1)).toEqual({ action: "reconnect", delayMs: 4_000 });
    expect(decideReconnect(undefined, 2)).toEqual({ action: "reconnect", delayMs: 8_000 });
    expect(decideReconnect(428, 20)).toEqual({ action: "reconnect", delayMs: 300_000 });
  });
});

describe("JID helpers", () => {
  it("normalizes device suffixes and case", () => {
    expect(normalizeJid("97412345678:3@s.whatsapp.net")).toBe("97412345678@s.whatsapp.net");
    expect(normalizeJid("123456789012345:12@LID")).toBe("123456789012345@lid");
  });

  it("gets phone digits only from phone JIDs", () => {
    expect(phoneFromPnJid("97412345678:2@s.whatsapp.net")).toBe("97412345678");
    expect(phoneFromPnJid("123456789012345@lid")).toBeUndefined();
    expect(phoneFromPnJid(undefined)).toBeUndefined();
  });
});
