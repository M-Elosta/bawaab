// Fixes from the code review of December 16, 2026. One block per finding.
import { describe, expect, it } from "vitest";
import { INTERRUPTED_ERROR, MAX_SEND_ATTEMPTS, OutboxWorker } from "../src/bot/outbox.ts";
import { setup } from "./helpers.ts";

/** A worker on the same table whose sleeps run `during` (the typing pause is the only sleep here). */
function workerWith(t: ReturnType<typeof setup>, during: () => void) {
  return new OutboxWorker({
    repo: t.repo,
    wa: t.wa,
    config: t.config,
    settings: t.settings,
    logger: t.logger,
    random: () => 0.5,
    guard: t.protection,
    sleep: async () => during(),
  });
}

/** One warm message, past its short random delay. */
function queueOne(t: ReturnType<typeof setup>, body = "hello"): number {
  const id = t.repo.enqueue({ kind: "summary", toJid: "1@s.whatsapp.net", body, applicationId: null });
  t.advance(20 * 60_000);
  return id;
}

describe("P0: switching sending off while typing", () => {
  it("doesn't send when sending is switched off during the typing pause", async () => {
    const t = setup();
    queueOne(t);
    const worker = workerWith(t, () => t.protection.setSending(false));
    expect(await worker.step()).toBe("paused");
    expect(t.wa.sent).toHaveLength(0);
    // Still waiting, not lost: it goes once sending is back on and the hold has passed.
    t.protection.setSending(true);
    await t.flush();
    expect(t.wa.sent.map((m) => m.text)).toEqual(["hello"]);
  });

  it("doesn't send a message cancelled during the typing pause", async () => {
    const t = setup();
    const id = queueOne(t);
    const worker = workerWith(t, () => t.repo.db.prepare("UPDATE outbox SET cancelled_at = ? WHERE id = ?").run(t.clock.now.toISOString(), id));
    expect(await worker.step()).toBe("skipped");
    expect(t.wa.sent).toHaveLength(0);
  });

  it("doesn't send when the quiet hours start during the typing pause", async () => {
    // 22:59 in Qatar once queued; quiet hours start at 23:00 by default.
    const t = setup({ start: "2026-12-10T19:39:00.000Z" });
    queueOne(t);
    const worker = workerWith(t, () => t.advance(2 * 60_000));
    expect(await worker.step()).toBe("quiet");
    expect(t.wa.sent).toHaveLength(0);
  });
});

describe("P0: no duplicate after a crash", () => {
  it("never resends a message left marked as being sent, and shows it as failed", async () => {
    const t = setup();
    const id = queueOne(t);
    // A previous run handed it to WhatsApp and died before recording it.
    expect(t.repo.claimSending(id)).toBe(true);
    expect(await t.outbox.step()).toBe("idle");
    expect(t.wa.sent).toHaveLength(0);
    expect(t.repo.countFailed(MAX_SEND_ATTEMPTS)).toBe(1);
    expect(t.repo.getOutbox(id)?.lastError).toBe(INTERRUPTED_ERROR);
  });

  it("a crash right after WhatsApp took the message doesn't send it again", async () => {
    const t = setup();
    const app = t.repo.createApplication({ groupJid: "g@g.us", requesterJid: "1@s.whatsapp.net", state: "WAITING_REPLY", actor: "bot" });
    const id = t.repo.enqueue({ kind: "message", toJid: "1@s.whatsapp.net", body: "hi there", applicationId: app.id });
    t.advance(20 * 60_000);
    // Recording the send fails halfway (as if the process died): nothing of it is kept.
    const addEvent = t.repo.addEvent.bind(t.repo);
    t.repo.addEvent = () => {
      throw new Error("crash");
    };
    await expect(t.outbox.step()).rejects.toThrow("crash");
    t.repo.addEvent = addEvent;
    expect(t.wa.sent).toHaveLength(1);
    expect(t.repo.getOutbox(id)?.sentAt).toBeNull(); // the whole record rolled back
    expect(t.repo.listMessages(app.id)).toHaveLength(0);
    // After the restart: not sent again.
    await t.flush();
    expect(t.wa.sent).toHaveLength(1);
    expect(t.repo.getOutbox(id)?.lastError).toBe(INTERRUPTED_ERROR);
  });

  it("a normal send leaves nothing marked as being sent", async () => {
    const t = setup();
    const id = queueOne(t);
    expect(await t.outbox.step()).toBe("sent");
    const row = t.repo.db.prepare("SELECT sending_at, sent_at FROM outbox WHERE id = ?").get(id) as { sending_at: string | null; sent_at: string | null };
    expect(row.sending_at).toBeNull();
    expect(row.sent_at).not.toBeNull();
  });

  it("a failed send can still be tried again", async () => {
    const t = setup();
    const id = queueOne(t);
    t.wa.failSends = 1;
    expect(await t.outbox.step()).toBe("failed");
    expect(t.repo.getOutbox(id)?.lastError).not.toBe(INTERRUPTED_ERROR);
    await t.flush();
    expect(t.wa.sent).toHaveLength(1);
  });
});

describe("P1: one waiting reconnect at most", () => {
  /** Timers that only run when told to. */
  function fakeTimers() {
    let next = 0;
    const waiting = new Map<number, () => void>();
    return {
      timers: {
        set: (fn: () => void) => {
          waiting.set(++next, fn);
          return next;
        },
        clear: (h: unknown) => void waiting.delete(h as number),
      },
      fireAll: () => {
        for (const [h, fn] of [...waiting]) {
          waiting.delete(h);
          fn();
        }
      },
      count: () => waiting.size,
    };
  }

  it("a manual reconnect cancels the automatic one that was waiting", async () => {
    const { ReconnectTimer } = await import("../src/bot/reconnect-timer.ts");
    const f = fakeTimers();
    const retry = new ReconnectTimer(f.timers);
    let connects = 0;
    retry.schedule(4_000, () => connects++);
    expect(retry.pending()).toBe(true);
    retry.cancel(); // what reconnect(), unlink() and stop() do first
    f.fireAll();
    expect(connects).toBe(0);
    expect(retry.pending()).toBe(false);
  });

  it("a new close replaces the waiting reconnect instead of adding a second", async () => {
    const { ReconnectTimer } = await import("../src/bot/reconnect-timer.ts");
    const f = fakeTimers();
    const retry = new ReconnectTimer(f.timers);
    let connects = 0;
    retry.schedule(2_000, () => connects++);
    retry.schedule(4_000, () => connects++);
    expect(f.count()).toBe(1);
    f.fireAll();
    expect(connects).toBe(1);
  });

  it("a timer that fires after being cancelled does nothing", async () => {
    const { ReconnectTimer } = await import("../src/bot/reconnect-timer.ts");
    let fire: (() => void) | undefined;
    // clear() that fails to stop the timer (it already started running).
    const retry = new ReconnectTimer({ set: (fn) => ((fire = fn), 1), clear: () => undefined });
    let connects = 0;
    retry.schedule(2_000, () => connects++);
    retry.cancel();
    fire?.();
    expect(connects).toBe(0);
  });
});
