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

describe("P1: the retention wipe covers outbox and group operations", () => {
  const LID = "123456789012345@lid";
  const GROUP = "120363000000000000@g.us";
  const day = 86_400_000;
  const cutoff = (t: ReturnType<typeof setup>) => new Date(t.clock.now.getTime() - 30 * day).toISOString();

  /** A rejected application with a sent message, a waiting one and a finished rejection in WhatsApp. */
  function rejected(t: ReturnType<typeof setup>) {
    const app = t.repo.createApplication({ groupJid: GROUP, requesterJid: LID, phone: "97455555555", state: "WAITING_REPLY", actor: "bot" });
    const sent = t.repo.enqueue({ kind: "message", toJid: LID, body: "Hi Ahmed, your Andrew ID?", applicationId: app.id });
    t.repo.markSent(sent);
    const waiting = t.repo.enqueue({ kind: "rejected", toJid: LID, body: "Sorry Ahmed", applicationId: app.id });
    const op = t.repo.addGroupOp({
      applicationId: app.id, groupJid: GROUP, requesterJid: LID, action: "reject", targetState: null, actor: "user",
      eventAction: "rejected", detail: "Ahmed, 97455555555", note: "private note", message: "Sorry Ahmed", notBefore: null,
    });
    t.repo.finishGroupOp(op, "done");
    t.repo.transition(app.id, "REJECTED", { actor: "user", action: "rejected" });
    return { app, sent, waiting, op };
  }

  it("removes recipients and texts from the outbox and never sends what was waiting", async () => {
    const t = setup();
    const { app, sent, waiting } = rejected(t);
    t.advance(31 * day);
    expect(t.repo.wipeClosedBefore(cutoff(t))).toBe(1);
    const rows = t.repo.db.prepare("SELECT to_jid, body, cancelled_at FROM outbox WHERE application_id = ? ORDER BY id").all(app.id) as { to_jid: string; body: string; cancelled_at: string | null }[];
    expect(rows.map((r) => [r.to_jid, r.body])).toEqual([["wiped", ""], ["wiped", ""]]);
    expect(t.repo.getOutbox(waiting)?.cancelledAt).not.toBeNull();
    expect(t.repo.getOutbox(sent)?.cancelledAt).toBeNull(); // it was sent: stays counted as sent
    await t.flush();
    expect(t.wa.sent).toHaveLength(0);
  });

  it("removes the WhatsApp ID, notes and message from approvals and rejections", () => {
    const t = setup();
    const { op } = rejected(t);
    t.advance(31 * day);
    t.repo.wipeClosedBefore(cutoff(t));
    const row = t.repo.db.prepare("SELECT requester_jid, detail, note, message FROM group_ops WHERE id = ?").get(op);
    expect(row).toEqual({ requester_jid: "wiped", detail: null, note: null, message: null });
    expect(JSON.stringify(t.repo.db.prepare("SELECT * FROM outbox").all())).not.toContain("Ahmed");
  });

  it("waits while a rejection still has to happen in WhatsApp", () => {
    const t = setup();
    const app = t.repo.createApplication({ groupJid: GROUP, requesterJid: LID, state: "WAITING_REPLY", actor: "bot" });
    t.repo.transition(app.id, "REJECTED", { actor: "user", action: "rejected" });
    t.repo.addGroupOp({
      applicationId: app.id, groupJid: GROUP, requesterJid: LID, action: "reject", targetState: null, actor: "user",
      eventAction: "rejected", detail: null, note: null, message: null, notBefore: null,
    });
    t.advance(31 * day);
    expect(t.repo.wipeClosedBefore(cutoff(t))).toBe(0);
    expect(t.repo.getApplication(app.id)?.requesterJid).toBe(LID);
  });
});

describe("P1: a message WhatsApp delivers twice is handled once", () => {
  const LID = "123456789012345@lid";
  const GROUP = "120363000000000000@g.us";

  async function applicant() {
    const t = setup();
    t.wa.pending.push({ jid: LID });
    await t.bot.handleJoinRequest({ groupJid: GROUP, requesterJid: LID, action: "created" });
    const app = t.repo.listApplications()[0]!;
    return { t, app };
  }
  const incoming = (t: ReturnType<typeof setup>, app: { id: number }) => t.repo.listMessages(app.id).filter((m) => m.direction === "in");

  it("ignores the same WhatsApp message ID a second time", async () => {
    const { t, app } = await applicant();
    await t.bot.handleText({ fromJid: LID, text: "Hi, I'm Ahmed", id: "3EB0ABC" });
    await t.bot.handleText({ fromJid: LID, text: "Hi, I'm Ahmed", id: "3EB0ABC" });
    expect(incoming(t, app)).toHaveLength(1);
    expect(t.repo.listEvents(app.id).filter((e) => e.action === "reply_received")).toHaveLength(1);
  });

  it("still handles two different messages with the same text", async () => {
    const { t, app } = await applicant();
    await t.bot.handleText({ fromJid: LID, text: "ok", id: "A1" });
    await t.bot.handleText({ fromJid: LID, text: "ok", id: "A2" });
    expect(incoming(t, app)).toHaveLength(2);
  });

  it("keeps the ID only as a hash", async () => {
    const { t } = await applicant();
    await t.bot.handleText({ fromJid: LID, text: "hello", id: "3EB0XYZ" });
    const rows = JSON.stringify(t.repo.db.prepare("SELECT * FROM seen_incoming").all());
    expect(rows).not.toContain("3EB0XYZ");
    expect(rows).not.toContain("123456789012345");
  });

  it("handles a message held while replies were off when they're switched back on", async () => {
    const { t, app } = await applicant();
    t.settings.setReceiving(false);
    await t.bot.handleText({ fromJid: LID, text: "Hi, I'm Ahmed", id: "HELD1" });
    expect(incoming(t, app)).toHaveLength(0);
    await t.bot.setReceiving(true);
    expect(incoming(t, app)).toHaveLength(1);
    // And WhatsApp delivering it again afterwards changes nothing.
    await t.bot.handleText({ fromJid: LID, text: "Hi, I'm Ahmed", id: "HELD1" });
    expect(incoming(t, app)).toHaveLength(1);
  });

  it("forgets IDs after 30 days", async () => {
    const t = setup();
    expect(t.repo.markIncomingSeen(LID, "X")).toBe(true);
    expect(t.repo.markIncomingSeen(LID, "X")).toBe(false);
    t.advance(31 * 86_400_000);
    expect(t.repo.markIncomingSeen(LID, "Y")).toBe(true);
    expect((t.repo.db.prepare("SELECT COUNT(*) AS n FROM seen_incoming").get() as { n: number }).n).toBe(1);
  });
});

describe("P1: catching up after every reconnect", () => {
  it("runs after every connect, not only the first", async () => {
    const { CatchUp } = await import("../src/bot/catch-up.ts");
    let runs = 0;
    const catchUp = new CatchUp(async () => runs++);
    await catchUp.onConnected();
    await catchUp.onConnected();
    await catchUp.onConnected();
    expect(runs).toBe(3);
  });

  it("never runs two at once, and a connect during a run makes it run once more afterwards", async () => {
    const { CatchUp } = await import("../src/bot/catch-up.ts");
    let runs = 0;
    let active = 0;
    let most = 0;
    let finish: () => void = () => undefined;
    const catchUp = new CatchUp(() => {
      runs++;
      active++;
      most = Math.max(most, active);
      return new Promise<void>((resolve) => (finish = () => (active--, resolve())));
    });
    const first = catchUp.onConnected();
    // Two quick reconnects while the first is still running (its calls may have hit the old connection).
    await catchUp.onConnected();
    await catchUp.onConnected();
    expect(runs).toBe(1);
    finish();
    await new Promise((r) => setImmediate(r));
    expect(runs).toBe(2); // once more, not twice more
    finish();
    await first;
    expect(runs).toBe(2);
    expect(most).toBe(1);
  });

  it("a failed catch-up doesn't stop the next one", async () => {
    const { CatchUp } = await import("../src/bot/catch-up.ts");
    const errors: unknown[] = [];
    let runs = 0;
    const catchUp = new CatchUp(async () => {
      if (++runs === 1) throw new Error("WhatsApp timed out");
    }, (err) => errors.push(err));
    await catchUp.onConnected();
    await catchUp.onConnected();
    expect(runs).toBe(2);
    expect(errors).toHaveLength(1);
  });

  it("a request made while disconnected is picked up after the reconnect", async () => {
    const { CatchUp } = await import("../src/bot/catch-up.ts");
    const t = setup();
    const catchUp = new CatchUp(() => t.bot.reconcile());
    await catchUp.onConnected(); // the first connect: nothing waiting
    expect(t.repo.listApplications()).toHaveLength(0);
    // Disconnected: a request comes in and its event never reaches the bot.
    t.wa.connected = false;
    t.wa.pending.push({ jid: "123456789012345@lid" });
    t.wa.connected = true;
    await catchUp.onConnected(); // the reconnect
    expect(t.repo.listApplications()).toHaveLength(1);
  });
});

describe("P2: the top bar says when the bot is connected but not running", () => {
  const page = async (t: ReturnType<typeof setup>) => (await t.web().request("/status")).text();

  it("shows Bot running only when nothing is switched off or paused", async () => {
    const t = setup();
    expect(await page(t)).toContain('<a class="bot ok" href="/status" title="Bot running" aria-label="Bot running. Open Status">Bot running</a>');
  });

  it("shows sending switched off", async () => {
    const t = setup();
    t.protection.setSending(false);
    const html = await page(t);
    expect(html).not.toContain("Bot running");
    expect(html).toContain('<a class="bot warn" href="/status" title="Bot connected: Sending off" aria-label="Bot connected: Sending off. Open Status">Sending off</a>');
  });

  it("shows replies switched off, and both together", async () => {
    const t = setup();
    t.settings.setReceiving(false);
    expect(await page(t)).toContain(">Replies off</a>");
    t.protection.setSending(false);
    // Short enough for a phone: the first, and how many more. All of them on hover and for screen readers.
    const both = await page(t);
    expect(both).toContain('title="Bot connected: Sending off, Replies off"');
    expect(both).toContain(">Sending off +1</a>");
  });

  it("shows the wait for Start sending after a new link", async () => {
    const t = setup();
    t.protection.onNewLink();
    const html = await page(t);
    expect(html).toContain(">Press Start sending</a>");
    // Status explains it at the top, with the button.
    expect(html.indexOf("Right now")).toBeLessThan(html.indexOf("Switches"));
    expect(html).toContain("Sending waits for you to press Start sending.");
    expect(html.indexOf('action="/status/start"')).toBeLessThan(html.indexOf("Switches"));
  });
});
