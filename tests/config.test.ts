import { describe, expect, it } from "vitest";
import { ConfigError, formatConfigSummary, maskPhone, parseConfig } from "../src/config.ts";

const HASH = "scrypt:16384:8:1:AAAAAAAAAAAAAAAAAAAAAA:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const valid = {
  USER_PASSWORD_HASH: HASH,
  GROUP_JID: "120363000000000000@g.us",
  GROUP_NAME: "Test Group",
  ADMIN_PHONE: "97412345678",
  DASHBOARD_URL: "https://server.tailnet.ts.net",
};

function errorOf(env: Record<string, string | undefined>): string {
  try {
    parseConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message;
  }
  throw new Error("expected parseConfig to throw");
}

describe("parseConfig", () => {
  it("accepts the required values and fills in defaults", () => {
    const c = parseConfig(valid);
    expect(c.GROUP_JID).toBe("120363000000000000@g.us");
    expect(c.LAT).toBe(25.2854);
    expect(c.LNG).toBe(51.531);
    expect(c.FAJR_OFFSET_MINUTES).toBe(0);
    expect(c.REMINDER_AFTER_HOURS).toBe(24);
    expect(c.REPLY_DEADLINE_HOURS).toBe(72);
    expect(c.RETENTION_DAYS).toBe(30);
    expect(c.MAX_MESSAGES_PER_DAY).toBe(60);
    expect(c.SEND_DELAY_MIN_SEC).toBe(20);
    expect(c.SEND_DELAY_MAX_SEC).toBe(90);
    expect(c.PORT).toBe(8080);
    expect(c.TZ).toBe("Asia/Qatar");
    expect(c.DIRECTORY_LOOKUP_URL).toBeUndefined();
  });

  it("turns number strings into numbers", () => {
    const c = parseConfig({ ...valid, PORT: "3000", LAT: "25.5", FAJR_OFFSET_MINUTES: "-5" });
    expect(c.PORT).toBe(3000);
    expect(c.LAT).toBe(25.5);
    expect(c.FAJR_OFFSET_MINUTES).toBe(-5);
  });

  it("treats blank and whitespace-only values as not set", () => {
    const c = parseConfig({ ...valid, DIRECTORY_LOOKUP_URL: "", PORT: "   " });
    expect(c.DIRECTORY_LOOKUP_URL).toBeUndefined();
    expect(c.PORT).toBe(8080);
  });

  it("ignores unrelated environment variables", () => {
    const c = parseConfig({ ...valid, HOME: "/root", PATH: "/usr/bin" });
    expect(c).not.toHaveProperty("HOME");
  });

  it("lists every missing required value in one error", () => {
    const msg = errorOf({});
    expect(msg).toContain("ADMIN_PHONE: is required");
    expect(msg).toContain("DASHBOARD_URL:");
  });

  it("treats GROUP_JID and GROUP_NAME as optional first-run defaults", () => {
    const { GROUP_JID: _j, GROUP_NAME: _n, ...rest } = valid;
    const c = parseConfig(rest);
    expect(c.GROUP_JID).toBeUndefined();
    expect(formatConfigSummary(c)).toContain("not set");
  });

  it("requires the user password hash and checks both hash formats", () => {
    const { USER_PASSWORD_HASH: _u, ...rest } = valid;
    expect(errorOf(rest)).toContain("USER_PASSWORD_HASH: is required");
    expect(errorOf({ ...valid, USER_PASSWORD_HASH: "hunter2" })).toContain("USER_PASSWORD_HASH: must be a hash");
    expect(errorOf({ ...valid, AGENT_PASSWORD_HASH: "$2b$10$abc" })).toContain("AGENT_PASSWORD_HASH:");
    expect(parseConfig({ ...valid, AGENT_PASSWORD_HASH: HASH }).AGENT_PASSWORD_HASH).toBe(HASH);
  });

  it("rejects a group JID that is not a group", () => {
    expect(errorOf({ ...valid, GROUP_JID: "97412345678@s.whatsapp.net" })).toContain("GROUP_JID:");
  });

  it("rejects an admin phone with + or placeholder letters", () => {
    expect(errorOf({ ...valid, ADMIN_PHONE: "+97412345678" })).toContain("ADMIN_PHONE:");
    expect(errorOf({ ...valid, ADMIN_PHONE: "974XXXXXXXX" })).toContain("ADMIN_PHONE:");
  });

  it("rejects non-numbers, fractions and out-of-range numbers", () => {
    expect(errorOf({ ...valid, PORT: "abc" })).toContain("PORT: must be a number");
    expect(errorOf({ ...valid, PORT: "80.5" })).toContain("PORT: must be a whole number");
    expect(errorOf({ ...valid, PORT: "70000" })).toContain("PORT: must be at most 65535");
    expect(errorOf({ ...valid, LAT: "91" })).toContain("LAT:");
  });

  it("rejects a min send delay larger than the max", () => {
    const msg = errorOf({ ...valid, SEND_DELAY_MIN_SEC: "100", SEND_DELAY_MAX_SEC: "50" });
    expect(msg).toContain("SEND_DELAY_MIN_SEC: must not be larger than SEND_DELAY_MAX_SEC");
  });

  it("rejects a reminder that would come after the deadline", () => {
    const msg = errorOf({ ...valid, REMINDER_AFTER_HOURS: "72", REPLY_DEADLINE_HOURS: "72" });
    expect(msg).toContain("REMINDER_AFTER_HOURS:");
  });

  it("accepts a directory URL with or without {ANDREW_ID}", () => {
    expect(parseConfig({ ...valid, DIRECTORY_LOOKUP_URL: "https://www.cmu.edu/directory-contact" }).DIRECTORY_LOOKUP_URL).toBe("https://www.cmu.edu/directory-contact");
    expect(parseConfig({ ...valid, DIRECTORY_LOOKUP_URL: "https://directory.example.edu/?q={ANDREW_ID}" }).DIRECTORY_LOOKUP_URL).toContain(
      "{ANDREW_ID}",
    );
  });

  it("listens on 127.0.0.1 unless HOST says otherwise", () => {
    expect(parseConfig(valid).HOST).toBe("127.0.0.1");
    expect(parseConfig({ ...valid, HOST: "0.0.0.0" }).HOST).toBe("0.0.0.0");
    expect(errorOf({ ...valid, HOST: "my server" })).toContain("HOST:");
  });

  it("rejects bad URLs and unknown time zones", () => {
    expect(errorOf({ ...valid, DASHBOARD_URL: "not a url" })).toContain("DASHBOARD_URL:");
    expect(errorOf({ ...valid, DIRECTORY_LOOKUP_URL: "javascript:alert(1)" })).toContain("DIRECTORY_LOOKUP_URL:");
    expect(errorOf({ ...valid, TZ: "Mars/Olympus" })).toContain("TZ:");
  });
});

describe("maskPhone", () => {
  it("keeps the country code and last two digits", () => {
    expect(maskPhone("97412345678")).toBe("974******78");
  });
});

describe("formatConfigSummary", () => {
  it("never prints the full admin phone", () => {
    const summary = formatConfigSummary(parseConfig(valid));
    expect(summary).not.toContain("97412345678");
    expect(summary).toContain("974******78");
  });
});
