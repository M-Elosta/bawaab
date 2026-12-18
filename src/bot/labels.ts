// Keeps a WhatsApp Business label on each applicant's chat (Waiting, Accepted,
// Rejected or Blacklisted), matching where the application stands. Runs on its own
// timer, one chat at a time, apart from approvals and rejections: a label that
// fails never holds up a decision, it is just tried again later.
import { CHAT_LABEL_INFO, chatLabelFor, isChatLabel, nextLabelId, noteLabelEdit, parseLabelBook, type ChatLabel, type LabelBook } from "../core/labels.ts";
import { WIPED, type ChatLabelJob, type Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import type { BotProtection } from "./handlers.ts";
import type { LabelEdit, WhatsApp } from "./whatsapp.ts";

/** Meta key: the label IDs the bot uses, and every label ID seen (JSON, see LabelBook). */
export const LABEL_BOOK_KEY = "chat_labels";
/** Meta key: after a failure, no label calls until this time (ISO). */
export const LABEL_RETRY_KEY = "chat_labels_retry_at";

/** After a failed try, wait this long before the next label call (any chat). */
export const LABEL_RETRY_MS = 10 * 60_000;
/** After this many failed tries for one chat, leave its label as it is until its state changes again. */
export const LABEL_GIVE_UP_AFTER = 3;

export interface ChatLabelerDeps {
  repo: Repo;
  wa: WhatsApp;
  logger: Logger;
  protection?: Pick<BotProtection, "pausedReason" | "allBlockedUntil"> | undefined;
  /** The wait after each chat labeled (default: a random 15 to 45 seconds). */
  gapMs?: (() => number) | undefined;
}

/** After labeling a chat, a random wait before the next one, so a big batch (like past applicants) goes slowly. */
export function randomLabelGapMs(): number {
  return 15_000 + Math.floor(Math.random() * 30_000);
}

export type LabelRunResult = "idle" | "offline" | "paused" | "waiting" | "skipped" | "labeled" | "failed";

export class ChatLabeler {
  private readonly deps: ChatLabelerDeps;
  private running = false;
  /** No label calls before this time (ms): the random gap after the last chat labeled. */
  private nextAt = 0;

  constructor(deps: ChatLabelerDeps) {
    this.deps = deps;
  }

  /** WhatsApp told us about a label (created, renamed, deleted): remember it. */
  onLabelEdit(edit: LabelEdit): void {
    this.saveBook(noteLabelEdit(this.book(), edit));
  }

  /**
   * Update the label on the next chat that needs it. Called every 15 seconds.
   * Holds back while WhatsApp is offline, while sending is paused or waiting after
   * a connect, and for a while after a failure.
   */
  async process(): Promise<LabelRunResult> {
    if (this.running) return "waiting";
    const { repo, wa, protection } = this.deps;
    const job = repo.nextChatLabelJob();
    if (!job) return "idle";
    if (!wa.isConnected()) return "offline";
    if (protection?.pausedReason()) return "paused";
    const now = repo.now().getTime();
    const hold = protection?.allBlockedUntil?.();
    if (hold && hold.getTime() > now) return "paused";
    const retryAt = repo.getMeta(LABEL_RETRY_KEY);
    if (retryAt && new Date(retryAt).getTime() > now) return "waiting";
    if (this.nextAt > now) return "waiting";

    // A wiped application has no chat to label any more.
    if (job.requesterJid === WIPED) {
      repo.setChatLabel(job.id, job.label, job.state);
      return "skipped";
    }
    const current = isChatLabel(job.label) ? job.label : null;
    const wanted = chatLabelFor(job.state, repo.endingActions([job.id]).get(job.id) ?? []);
    // Labels left on the chat from this person's older applications.
    const leftover = repo.otherChatLabels(job.requesterJid, job.id).filter(isChatLabel).filter((l) => l !== current);
    if (current === wanted && leftover.length === 0) {
      repo.setChatLabel(job.id, current, job.state);
      return "skipped";
    }

    this.running = true;
    try {
      await this.relabel(job, current, wanted, leftover);
      repo.deleteMeta(LABEL_RETRY_KEY);
      this.nextAt = repo.now().getTime() + (this.deps.gapMs ?? randomLabelGapMs)();
      return "labeled";
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      repo.setMeta(LABEL_RETRY_KEY, new Date(now + LABEL_RETRY_MS).toISOString());
      const failures = repo.chatLabelFailed(job.id, LABEL_GIVE_UP_AFTER);
      this.deps.logger.warn({ applicationId: job.id, failures, err: error }, "could not update the WhatsApp chat label, trying again later");
      if (failures >= LABEL_GIVE_UP_AFTER) {
        repo.addEvent(job.id, "bot", "chat_label_failed", `Could not set the WhatsApp chat label (${error}).`);
      }
      return "failed";
    } finally {
      this.running = false;
    }
  }

  /**
   * Take every other label of ours off (so the chat only ever has one), then put the
   * wanted one on, unless the chat already has it. `leftover`: labels still on the
   * chat from this person's older applications.
   */
  private async relabel(job: ChatLabelJob, current: ChatLabel | null, wanted: ChatLabel | null, leftover: ChatLabel[]): Promise<void> {
    const { repo, wa, logger } = this.deps;
    if (current && current !== wanted) {
      const oldId = this.book().ids[current];
      // No ID: that label was deleted on the phone, so it's already gone from the chat.
      if (oldId) await wa.setChatLabel(job.requesterJid, oldId, false);
      repo.setChatLabel(job.id, null, null);
    }
    for (const label of leftover) {
      if (label === wanted) continue;
      const id = this.book().ids[label];
      if (id) await wa.setChatLabel(job.requesterJid, id, false);
    }
    const alreadyOn = wanted !== null && (current === wanted || leftover.includes(wanted));
    if (wanted && !alreadyOn) {
      const id = await this.ensureLabel(wanted);
      await wa.setChatLabel(job.requesterJid, id, true);
    }
    repo.clearOtherChatLabels(job.requesterJid, job.id);
    repo.setChatLabel(job.id, wanted, job.state);
    logger.info({ applicationId: job.id, from: current, to: wanted }, "WhatsApp chat label updated");
  }

  /** The label's ID, creating the label on the account first if the bot doesn't have one. */
  private async ensureLabel(label: ChatLabel): Promise<string> {
    const book = this.book();
    const known = book.ids[label];
    if (known) return known;
    const id = nextLabelId([...book.seen, ...Object.values(book.ids)]);
    const { name, color } = CHAT_LABEL_INFO[label];
    await this.deps.wa.createLabel(id, name, color);
    // Read again: WhatsApp may have sent label edits while we waited.
    const after = this.book();
    this.saveBook({ ids: { ...after.ids, [label]: id }, seen: after.seen.includes(id) ? after.seen : [...after.seen, id] });
    this.deps.logger.info({ label: name, id }, "created a WhatsApp chat label");
    return id;
  }

  private book(): LabelBook {
    return parseLabelBook(this.deps.repo.getMeta(LABEL_BOOK_KEY));
  }

  private saveBook(book: LabelBook): void {
    this.deps.repo.setMeta(LABEL_BOOK_KEY, JSON.stringify(book));
  }
}
