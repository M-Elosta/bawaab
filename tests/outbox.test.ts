import { describe, expect, it } from "vitest";
import { MAX_SEND_ATTEMPTS, pickDelayMs } from "../src/bot/outbox.ts";
import { HOUR, setup } from "./helpers.ts";

/** Queue n warm messages and move past their warm delay (3 to 20 minutes). */
function queue(t: ReturnType<typeof setup>, n: number) {
  for (let i = 0; i < n; i++) t.repo.enqueue({ kind: "summary", toJid: `${i}@s.whatsapp.net`, body: `m${i}`, applicationId: null });
  t.advance(20 * 60_000);
}

describe("pickDelayMs", () => {
  it("stays within min and max", () => {
    expect(pickDelayMs(20, 90, () => 0)).toBe(20_000);
    expect(pickDelayMs(20, 90, () => 0.999999)).toBe(90_000);
    expect(pickDelayMs(5, 5, () => 0.3)).toBe(5_000);
  });
});

describe("outbox worker", () => {
  it("sends one message per step, oldest first", async () => {
    const t = setup();
    queue(t, 2);
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent.map((m) => m.text)).toEqual(["m0"]);
    expect(await t.outbox.step()).toBe("waiting"); // replies are 3 to 20 minutes apart
    t.advance(20 * 60_000);
    expect(await t.outbox.step()).toBe("sent");
    expect(await t.outbox.step()).toBe("idle");
    expect(t.wa.sent.map((m) => m.text)).toEqual(["m0", "m1"]);
  });

  it("waits when offline and sends nothing", async () => {
    const t = setup();
    queue(t, 1);
    t.wa.connected = false;
    expect(await t.outbox.step()).toBe("offline");
    expect(t.repo.nextUnsent(MAX_SEND_ATTEMPTS)?.sentAt).toBeNull();
  });

  it("stops at the daily cap and continues after local midnight", async () => {
    // 2026-12-10 20:00 UTC = 23:00 in Qatar (20 minutes later after queue()).
    const t = setup({ start: "2026-12-10T20:00:00.000Z", env: { MAX_MESSAGES_PER_DAY: "2" } });
    // This test is about the cap at local midnight, inside the quiet hours: turn them off here.
    t.settings.setTiming({ ...t.settings.timing(), quietHours: { start: "00:00", end: "00:00" } });
    queue(t, 3);
    await t.outbox.step();
    t.advance(13 * 60_000); // replies are 3 to 20 minutes apart (12 at random 0.5)
    await t.outbox.step();
    t.advance(13 * 60_000);
    expect(await t.outbox.step()).toBe("capped");
    expect(t.repo.getMeta("cap_hit_on")).toBe("2026-12-10");
    t.advance(HOUR + 1); // past 00:00 in Qatar
    expect(await t.outbox.step()).toBe("waiting"); // the cap was a pause: it goes 3 to 20 minutes later
    t.advance(20 * 60_000);
    expect(await t.outbox.step()).toBe("sent");
    expect(t.wa.sent).toHaveLength(3);
  });

  it("retries failed sends and gives up after 5 attempts", async () => {
    const t = setup();
    queue(t, 1);
    t.wa.failSends = 10;
    for (let i = 0; i < MAX_SEND_ATTEMPTS; i++) {
      expect(await t.outbox.step()).toBe("failed");
      // Not again right away (each try shows "typing..." again): 10 minutes, then double each time.
      expect(await t.outbox.step()).not.toBe("failed");
      t.advance(10 * 60_000 * 2 ** i);
    }
    expect(await t.outbox.step()).toBe("idle");
    expect(t.repo.countFailed(MAX_SEND_ATTEMPTS)).toBe(1);
  });

  it("never sends a message twice, even across a restart", async () => {
    const t = setup();
    queue(t, 1);
    await t.outbox.step();
    // A "restart" is just a new worker reading the same table.
    const { OutboxWorker } = await import("../src/bot/outbox.ts");
    const again = new OutboxWorker({ repo: t.repo, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger, sleep: async () => {} });
    expect(await again.step()).toBe("idle");
    expect(t.wa.sent).toHaveLength(1);
  });
});
