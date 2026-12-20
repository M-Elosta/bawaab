// An application's history in plain words. Pure: no I/O.
//
// Events are stored with short codes ("intro_queued", "replied", ...). This turns
// them into lines a person reads ("Intro scheduled for 15:42", "Moved to review").
// State names (NEEDS_REVIEW) never show. A "scheduled" line shows only while that
// message is still waiting in the outbox; once sent, only the "sent" line remains.
import { ACTOR_LABELS, STATE_LABELS, STATES, type Actor, type State } from "./states.ts";

export interface HistoryEvent {
  at: string;
  actor: Actor;
  action: string;
  detail: string | null;
}

/** A message for this application still waiting in the outbox. */
export interface PendingMessage {
  kind: string;
  /** When it may be sent (not_before, or when it was queued if it can go any time). */
  sendAfter: string;
}

export interface HistoryLine {
  at: string;
  text: string;
  /** Extra words people wrote (a note, a reason) or that the bot recorded. Never applicant text. */
  detail?: string | undefined;
}

const KIND_LABELS: Record<string, string> = {
  intro: "Intro",
  reminder: "Reminder",
  reask: "Follow-up message",
  received: "\"Received\" message",
  also_received: "\"Also received\" message",
  approved: "Approval message",
  rejected: "Rejection message",
  expired: "Expiry message",
  message: "Message",
  alert: "Alert",
  summary: "Summary",
  opener: "Opener",
  form: "Intro with the form",
  nudge: "Reply asking for a join request",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? "Message";
}

const QUEUED_KIND: Record<string, string> = {
  intro_queued: "intro",
  opener_queued: "opener",
  form_queued: "form",
  reminder_queued: "reminder",
  also_received_queued: "also_received",
  reask_queued: "reask",
};

/** The outbox kind a "queued" event is about, or undefined if it isn't one. */
function queuedKind(e: HistoryEvent): string | undefined {
  if (QUEUED_KIND[e.action]) return QUEUED_KIND[e.action];
  if (e.action !== "message_queued") return undefined;
  const m = /The (\w+) message was queued/.exec(e.detail ?? "");
  return m?.[1] ?? "message";
}

/** "intro message sent" -> "intro". */
function sentKind(detail: string | null): string {
  return /^(\w+)/.exec(detail ?? "")?.[1] ?? "message";
}

const STATE_CODE = new RegExp(`\\b(${STATES.join("|")})\\b`, "g");

/** Replace state codes with their labels, and drop details that are only "A -> B". */
function cleanDetail(detail: string | null): string | undefined {
  if (!detail) return undefined;
  if (/^\s*[A-Z_]+\s*->\s*[A-Z_]+\s*$/.test(detail)) return undefined;
  return detail.replace(STATE_CODE, (code) => STATE_LABELS[code as State].toLowerCase());
}

function by(actor: Actor): string {
  return ACTOR_LABELS[actor];
}

/** One event in plain words, or undefined to leave it out. Queued events are handled by historyLines. */
export function describeEvent(e: HistoryEvent): HistoryLine | undefined {
  const at = e.at;
  const line = (text: string, detail?: string | undefined): HistoryLine => ({ at, text, ...(detail ? { detail } : {}) });
  const detail = cleanDetail(e.detail);
  switch (e.action) {
    case "requested":
      return /blacklist/i.test(e.detail ?? "") ? line("Join request received: on the blacklist, rejected without a message") : line("Join request received");
    case "reply_received":
    case "reply_completed":
      return line("Reply received");
    case "reply_ignored":
    case "chat_ignored":
      return line("Message received (not used)");
    case "replied": {
      const m = /(\d+) of (\d+) field/.exec(e.detail ?? "");
      return line("Moved to review", m ? `${m[1]} of ${m[2]} fields read from their messages` : undefined);
    }
    case "fields_filled":
      return line("Empty fields filled from a later message");
    case "received_shared":
      return line("\"Received\" message shared with another application", detail);
    case "approve":
    case "approved":
      return line(`Approved by ${by(e.actor)}`, detail);
    case "reject":
    case "rejected":
      return line(`Rejected by ${by(e.actor)}`, detail);
    case "reject_blacklist":
    case "rejected_and_blacklisted":
      return line(`Rejected and blacklisted by ${by(e.actor)}`, detail);
    case "needs_human":
    case "flagged":
      return line(`Marked "Needs a human" by ${by(e.actor)}`, detail);
    case "expired":
      return line("Closed: no reply before the deadline");
    case "blacklisted":
      return line("Rejected: on the blacklist");
    case "request_gone":
      return line("Cancelled: the request no longer exists in WhatsApp");
    case "withdrawn":
      return line("Cancelled: the applicant withdrew the request");
    case "approved_in_whatsapp":
      return line("Approved by an admin inside WhatsApp");
    case "handled_in_whatsapp":
      return line("Cancelled: handled inside WhatsApp (rejected by an admin, or gone)");
    case "message_sent":
      return line(`${kindLabel(sentKind(e.detail))} sent`);
    case "message_failed": {
      const m = /^(\w+): (.*)$/.exec(e.detail ?? "");
      return line(`${kindLabel(m?.[1] ?? "message")} could not be sent`, m?.[2]);
    }
    case "message_dropped": {
      const m = /the (\w+) message: application is (\w+)/.exec(e.detail ?? "");
      const state = m?.[2] && (STATES as readonly string[]).includes(m[2]) ? STATE_LABELS[m[2] as State].toLowerCase() : undefined;
      return line(`${kindLabel(m?.[1] ?? "message")} not sent${state ? `: the application was already ${state}` : ""}`);
    }
    case "note":
      return line(`${by(e.actor)} added a note`, detail);
    case "fields_edited":
      return line(`${by(e.actor)} edited fields`, detail?.replace(/^Edited: /, ""));
    case "blacklist_add":
      return line(`Added to the blacklist by ${by(e.actor)}`, /^phone /.test(e.detail ?? "") ? "phone number" : /andrew|\bID\b/i.test(e.detail ?? "") ? "ID" : undefined);
    case "whatsapp_error":
      return line("WhatsApp error", detail);
    case "opener_cancelled":
      return line("Opener cancelled: they wrote first");
    case "asks_cancelled":
      return line("Waiting messages asking for the form cancelled: already decided");
    case "waits_with_sibling":
      return line("No message: the same person's other application covers it", detail);
    case "message_cancelled":
      return line(`${kindLabel(e.detail ?? "message")} cancelled: the bot restarted, and it would have gone to someone who hasn't written yet`);
    case "whatsapp_rejected":
      return line("Rejected in WhatsApp");
    case "whatsapp_reject_failed":
      return line("Reject failed in WhatsApp", detail);
    case "group_op_retry":
      return line("WhatsApp wasn't connected; trying again", detail);
    case "group_op_queued":
      return line(`${e.detail === "approve" ? "Approval" : "Rejection"} waiting in the WhatsApp queue (WhatsApp allows only a few at a time)`);
    case "group_op_limited":
      return line("WhatsApp limited approvals and rejections; trying again in 10 minutes", detail);
    case "group_op_dropped": {
      const m = /^(approve|reject): the application is already (\w+)/.exec(e.detail ?? "");
      const state = m?.[2] && (STATES as readonly string[]).includes(m[2]) ? STATE_LABELS[m[2] as State].toLowerCase() : undefined;
      return line(`Queued ${m?.[1] === "approve" ? "approval" : "rejection"} not done${state ? `: the application was already ${state}` : ""}`);
    }
    default: {
      const words = e.action.replace(/_/g, " ");
      return line(words.charAt(0).toUpperCase() + words.slice(1), detail);
    }
  }
}

/**
 * The whole history, oldest first. `pending` is this application's messages still
 * waiting in the outbox; `clock` formats a time ("15:42").
 */
export function historyLines(events: readonly HistoryEvent[], pending: readonly PendingMessage[], clock: (iso: string) => string): HistoryLine[] {
  // Match each waiting message to the newest "queued" event of its kind.
  const waiting = new Map<string, PendingMessage[]>();
  for (const p of pending) waiting.set(p.kind, [...(waiting.get(p.kind) ?? []), p]);
  const scheduled = new Map<number, PendingMessage>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    const kind = queuedKind(e);
    const list = kind ? waiting.get(kind) : undefined;
    if (kind && list && list.length > 0) scheduled.set(i, list.pop()!);
  }

  const lines: HistoryLine[] = [];
  let messageAuthor: Actor | undefined;
  events.forEach((e, i) => {
    const kind = queuedKind(e);
    if (kind) {
      if (kind === "message") messageAuthor = e.actor;
      const p = scheduled.get(i);
      if (!p) return; // already sent (or dropped): the later event says so
      const when = clock(p.sendAfter);
      const text = kind === "message" ? `${by(e.actor)} wrote a message, scheduled for ${when}` : `${kindLabel(kind)} scheduled for ${when}`;
      lines.push({ at: e.at, text });
      return;
    }
    if (e.action === "message_sent" && sentKind(e.detail) === "message") {
      lines.push({ at: e.at, text: `${by(messageAuthor ?? "user")} sent a message` });
      return;
    }
    const line = describeEvent(e);
    if (line) lines.push(line);
  });
  return lines;
}
