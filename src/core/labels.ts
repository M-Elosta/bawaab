// WhatsApp Business chat labels: each applicant's chat shows one label for where
// their application stands (Waiting, Accepted, Rejected or Blacklisted). Pure: no I/O.
import { isOpen, type State } from "./states.ts";

export const CHAT_LABELS = ["waiting", "accepted", "rejected", "blacklisted"] as const;
export type ChatLabel = (typeof CHAT_LABELS)[number];

export function isChatLabel(value: unknown): value is ChatLabel {
  return typeof value === "string" && (CHAT_LABELS as readonly string[]).includes(value);
}

/**
 * The name shown in WhatsApp, and the color the bot gives a label when it creates it
 * (WhatsApp's own color numbers, 0 to 19). Change the color on the phone if you like:
 * the bot never edits a label after creating it.
 */
export const CHAT_LABEL_INFO: Readonly<Record<ChatLabel, { name: string; color: number }>> = {
  waiting: { name: "Waiting", color: 2 }, // yellow
  accepted: { name: "Accepted", color: 15 }, // green
  rejected: { name: "Rejected", color: 13 }, // red
  blacklisted: { name: "Blacklisted", color: 19 }, // purple
};

/**
 * The label an application's chat should carry, or null for none.
 * `endings` are its history actions that say how it ended (Repo.endingActions).
 *
 * - Still open (waiting for a reply, needs review, needs a human): Waiting.
 * - Approved (by the bot or by an admin in WhatsApp): Accepted.
 * - Rejected: Blacklisted if the blacklist rejected them or they were added to it, else Rejected.
 * - Timed out (no reply, so the bot rejected the request): Rejected.
 * - Cancelled (withdrawn, the request was gone, or handled in WhatsApp): no label,
 *   since none of the four is true and the bot can't tell what an admin did there.
 */
export function chatLabelFor(state: State, endings: readonly string[]): ChatLabel | null {
  if (isOpen(state)) return "waiting";
  switch (state) {
    case "APPROVED":
      return "accepted";
    case "REJECTED":
      return endings.includes("blacklisted") || endings.includes("rejected_and_blacklisted") ? "blacklisted" : "rejected";
    case "EXPIRED":
      return "rejected";
    default:
      return null;
  }
}

/**
 * Label IDs the bot creates start here. WhatsApp keeps label IDs as numbers; a phone
 * gives a new label the highest ID plus one. The bot can't list the labels that
 * already exist, so it starts well above any a person would have made, to never
 * overwrite one of theirs.
 */
export const FIRST_BOT_LABEL_ID = 1000;

/** The ID for a new label: one above every ID seen so far, and at least FIRST_BOT_LABEL_ID. */
export function nextLabelId(seenIds: readonly string[]): string {
  let max = FIRST_BOT_LABEL_ID - 1;
  for (const id of seenIds) {
    const n = Number(id);
    if (Number.isSafeInteger(n) && n > max) max = n;
  }
  return String(max + 1);
}

/** What the bot remembers about labels (stored as JSON in the meta table). */
export interface LabelBook {
  /** The WhatsApp label ID the bot uses for each of its labels. */
  ids: Partial<Record<ChatLabel, string>>;
  /** Every label ID seen on this account (created by anyone), to pick new IDs above them. */
  seen: string[];
}

export function emptyLabelBook(): LabelBook {
  return { ids: {}, seen: [] };
}

/** Read the stored book; anything unreadable counts as empty. */
export function parseLabelBook(json: string | undefined): LabelBook {
  if (!json) return emptyLabelBook();
  try {
    const raw = JSON.parse(json) as { ids?: unknown; seen?: unknown };
    const ids: LabelBook["ids"] = {};
    if (raw.ids && typeof raw.ids === "object") {
      for (const [key, value] of Object.entries(raw.ids)) if (isChatLabel(key) && typeof value === "string") ids[key] = value;
    }
    const seen = Array.isArray(raw.seen) ? raw.seen.filter((s): s is string => typeof s === "string") : [];
    return { ids, seen };
  } catch {
    return emptyLabelBook();
  }
}

/**
 * WhatsApp told us a label was created, renamed or deleted (by the phone or by us).
 * A deleted label of ours is forgotten, so it is created again when next needed. A
 * live label named like one of ours (Waiting, Accepted...) is used if we have none yet.
 */
export function noteLabelEdit(book: LabelBook, edit: { id: string; name?: string | undefined; deleted?: boolean | undefined }): LabelBook {
  const seen = book.seen.includes(edit.id) ? book.seen : [...book.seen, edit.id];
  const ids = { ...book.ids };
  for (const label of CHAT_LABELS) {
    if (edit.deleted && ids[label] === edit.id) delete ids[label];
  }
  if (!edit.deleted && edit.name) {
    const name = edit.name.trim().toLowerCase();
    const match = CHAT_LABELS.find((l) => CHAT_LABEL_INFO[l].name.toLowerCase() === name);
    if (match && !ids[match]) ids[match] = edit.id;
  }
  return { ids, seen };
}
