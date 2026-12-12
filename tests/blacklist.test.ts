import { describe, expect, it } from "vitest";
import { findMatch, normalizeBlacklistValue, normalizePhone, type BlacklistEntry } from "../src/core/blacklist.ts";

describe("blacklist values", () => {
  it("normalizes phone numbers to digits", () => {
    expect(normalizePhone("+974 1234-5678")).toBe("97412345678");
    expect(normalizePhone("00974 (1234) 5678")).toBe("97412345678");
    expect(normalizePhone("1234")).toBeUndefined();
    expect(normalizePhone("974abc")).toBeUndefined();
  });

  it("normalizes Andrew IDs", () => {
    expect(normalizeBlacklistValue("andrew_id", "AAli@andrew.cmu.edu")).toBe("aali");
    expect(normalizeBlacklistValue("andrew_id", "not valid!")).toBeUndefined();
  });

  it("matches on phone or Andrew ID", () => {
    const entries: BlacklistEntry[] = [
      { id: 1, kind: "phone", value: "97411111111", reason: null, createdAt: "", groupJid: null },
      { id: 2, kind: "andrew_id", value: "bad1", reason: null, createdAt: "", groupJid: null },
    ];
    expect(findMatch(entries, { phone: "97411111111" })?.id).toBe(1);
    expect(findMatch(entries, { andrewId: "bad1" })?.id).toBe(2);
    expect(findMatch(entries, { phone: "97422222222", andrewId: "good" })).toBeUndefined();
    expect(findMatch(entries, { phone: null, andrewId: null })).toBeUndefined();
  });
});
