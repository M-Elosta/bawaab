// Replies held by the quiet hours are spread across the morning: each gets its own
// random time between 08:00 and 11:00, and still 3 to 20 minutes apart.
import { describe, expect, it } from "vitest";
import { OutboxWorker } from "../src/bot/outbox.ts";
import { setup } from "./helpers.ts";

/** A Qatar local time (UTC+3) as a Date. */
const qatar = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+03:00`);

/** A setup whose outbox picks spread-out random values (not always 0.5). */
function withSpread(start: string) {
  const t = setup({ start });
  const values = [0.05, 0.95, 0.3, 0.7, 0.5, 0.15, 0.85];
  let i = 0;
  const random = () => values[i++ % values.length]!;
  const outbox = new OutboxWorker({ repo: t.repo, wa: t.wa, config: t.config, settings: t.settings, logger: t.logger, sleep: async () => {}, random, guard: t.protection });
  return { ...t, outbox };
}

/** Step the outbox once a minute until `until`, recording when each message went. */
async function runUntil(t: ReturnType<typeof withSpread>, until: Date) {
  const sentAt: Date[] = [];
  while (t.clock.now.getTime() < until.getTime()) {
    const before = t.wa.sent.length;
    await t.outbox.step();
    for (let k = before; k < t.wa.sent.length; k++) sentAt.push(new Date(t.clock.now));
    t.advance(60_000);
  }
  return sentAt;
}

describe("replies held by the quiet hours", () => {
  it("each goes at its own random time between 08:00 and 11:00, not all at 08:00", async () => {
    const t = withSpread(qatar("2026-12-10", "23:30").toISOString());
    for (const to of ["a", "b", "c", "d", "e"]) {
      t.repo.enqueue({ kind: "summary", toJid: `${to}@s.whatsapp.net`, body: to, applicationId: null });
      t.advance(20 * 60_000);
    }
    const sentAt = await runUntil(t, qatar("2026-12-11", "12:00"));
    expect(sentAt).toHaveLength(5);
    for (const at of sentAt) {
      expect(at.getTime()).toBeGreaterThan(qatar("2026-12-11", "08:00").getTime());
      expect(at.getTime()).toBeLessThanOrEqual(qatar("2026-12-11", "11:20").getTime());
    }
    // Spread out: the first and last are well over an hour apart.
    expect(sentAt.at(-1)!.getTime() - sentAt[0]!.getTime()).toBeGreaterThan(60 * 60_000);
    // Never two together: at least 3 minutes between replies.
    for (let k = 1; k < sentAt.length; k++) expect(sentAt[k]!.getTime() - sentAt[k - 1]!.getTime()).toBeGreaterThanOrEqual(3 * 60_000);
  });

  it("a reply due just before the quiet hours that didn't go is also moved, not sent at 08:00", async () => {
    const t = withSpread(qatar("2026-12-10", "22:50").toISOString());
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "a", applicationId: null });
    t.repo.setOutboxNotBefore(1, qatar("2026-12-10", "22:58").toISOString());
    t.setNow(qatar("2026-12-10", "23:01").toISOString()); // missed it: now the quiet hours
    const sentAt = await runUntil(t, qatar("2026-12-11", "12:00"));
    expect(sentAt).toHaveLength(1);
    expect(sentAt[0]!.getTime()).toBeGreaterThan(qatar("2026-12-11", "08:00").getTime());
    expect(sentAt[0]!.getTime()).toBeLessThanOrEqual(qatar("2026-12-11", "11:00").getTime());
  });

  it("a reply in the day still goes 3 to 20 minutes after it's queued", async () => {
    const t = withSpread(qatar("2026-12-10", "14:00").toISOString());
    t.repo.enqueue({ kind: "summary", toJid: "a@s.whatsapp.net", body: "a", applicationId: null });
    const sentAt = await runUntil(t, qatar("2026-12-10", "15:00"));
    expect(sentAt).toHaveLength(1);
    const after = sentAt[0]!.getTime() - qatar("2026-12-10", "14:00").getTime();
    expect(after).toBeGreaterThanOrEqual(3 * 60_000);
    expect(after).toBeLessThanOrEqual(21 * 60_000);
  });
});
