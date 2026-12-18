// The small interface the rest of the app uses to talk to WhatsApp.
// The real implementation (Baileys) is in whatsapp-baileys.ts; tests use
// whatsapp-fake.ts. Nothing outside those two files imports Baileys.
//
// About IDs (JIDs): since Baileys 7, a person can show up as a LID
// ("123456789012345@lid", hides the phone number) or as a phone JID
// ("97412345678@s.whatsapp.net"). Events give us one and, when WhatsApp
// sends it, the other as `altJid`. We store what we get and match on either.

export interface JoinRequestEvent {
  groupJid: string;
  /** The ID WhatsApp gave for the requester (usually a LID). */
  requesterJid: string;
  /** The requester's phone JID, when WhatsApp included it. */
  phoneJid?: string | undefined;
  /** created: new request. revoked: the person withdrew it. rejected: an admin rejected it. */
  action: string;
}

export interface IncomingText {
  fromJid: string;
  altJid?: string | undefined;
  text: string;
  /** WhatsApp's reference to this message, to mark it as read later. Opaque outside the adapter. */
  ref?: unknown;
  /** WhatsApp's own ID for this message (unique within the chat): a repeat delivery is ignored. */
  id?: string | undefined;
}

export interface Person {
  jid: string;
  altJid?: string | undefined;
}

export interface ParticipantsAddedEvent {
  groupJid: string;
  participants: Person[];
}

export interface GroupInfo {
  jid: string;
  name: string;
  size: number;
  botIsAdmin: boolean;
  approvalRequired: boolean;
}

/**
 * Where the WhatsApp link stands.
 * connecting: opening the connection. waiting_for_link: not linked yet, a QR code is ready.
 * connected: linked and online. logged_out: WhatsApp removed this device, link again.
 * stopped: gave up for another reason (replaced by another program, banned).
 */
export type LinkState = "connecting" | "waiting_for_link" | "connected" | "logged_out" | "stopped";

export interface LinkStatus {
  state: LinkState;
  /** When it entered this state (ISO). */
  since: string;
  /** The current QR code text, only while waiting_for_link. */
  qr?: string | undefined;
  /** The 8-character pairing code, if one was requested for this connection. */
  pairingCode?: string | undefined;
  /** Why it is logged_out or stopped. */
  reason?: string | undefined;
}

export type RequestActionResult =
  | { ok: true }
  | { ok: false; gone: boolean; error: string };

export interface WhatsAppEvents {
  onJoinRequest(event: JoinRequestEvent): void | Promise<void>;
  onText(message: IncomingText): void | Promise<void>;
  onParticipantsAdded(event: ParticipantsAddedEvent): void | Promise<void>;
  onConnected(): void | Promise<void>;
  /** A phone was freshly linked (new login), not just reconnected. */
  onNewLink?(): void | Promise<void>;
  /** The connection closed. 401 = logged out, 403 = forbidden; undefined if WhatsApp gave no code. */
  onDisconnected?(statusCode: number | undefined): void | Promise<void>;
  /**
   * WhatsApp's reach-out lock (error 463): messages to new contacts are blocked
   * until `endsAt` (unknown when only a 463 error was seen). `active: false` = lifted.
   */
  onReachoutLock?(update: { active: boolean; endsAt?: Date | undefined }): void | Promise<void>;
  /** A WhatsApp Business chat label was created, renamed or deleted (on the phone, or by the bot). */
  onLabelEdit?(edit: LabelEdit): void | Promise<void>;
}

export interface LabelEdit {
  id: string;
  name?: string | undefined;
  deleted?: boolean | undefined;
}

export interface WhatsApp {
  isConnected(): boolean;
  sendText(toJid: string, text: string): Promise<void>;
  /** Show (or stop showing) "typing..." in that chat. */
  sendTyping(toJid: string, typing: boolean): Promise<void>;
  /** Mark a received message as read (blue ticks). `ref` comes from IncomingText.ref. */
  markRead(ref: unknown): Promise<void>;
  /** Pending "ask to join" requests for a group. */
  listJoinRequests(groupJid: string): Promise<Person[]>;
  listGroupMembers(groupJid: string): Promise<Person[]>;
  /** Approve or reject one pending request. `gone` means the request no longer exists. */
  updateJoinRequest(groupJid: string, requesterJid: string, action: "approve" | "reject"): Promise<RequestActionResult>;
  /** Phone number (digits only) for a JID, if it is a phone JID or Baileys knows the LID's number. */
  phoneForJid(jid: string): Promise<string | undefined>;
  listGroups(): Promise<GroupInfo[]>;
  /** The bot's own JIDs (phone and LID), to ignore its own messages. */
  ownJids(): string[];
  linkStatus(): LinkStatus;
  /** Ask WhatsApp for a pairing code to link by typing it on the phone. Only while waiting_for_link. */
  requestPairingCode(phoneDigits: string): Promise<string>;
  /** Log out (if linked), delete the saved login, and start again with a fresh QR code. */
  unlink(): Promise<void>;
  /** Connect again with the saved login (after being replaced by another program). */
  reconnect(): Promise<void>;
  /** Create (or overwrite) a WhatsApp Business chat label with this ID. Business accounts only. */
  createLabel(id: string, name: string, color: number): Promise<void>;
  /** Put a chat label on a chat (`on`), or take it off. Business accounts only. */
  setChatLabel(chatJid: string, labelId: string, on: boolean): Promise<void>;
}

/** "ABCD1234" -> "ABCD-1234", the way WhatsApp shows it. */
export function formatPairingCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** "97412345678@s.whatsapp.net" -> "97412345678@s.whatsapp.net". Lowercases and strips the ":device" part. */
export function normalizeJid(jid: string): string {
  const at = jid.indexOf("@");
  if (at === -1) return jid.toLowerCase();
  const user = jid.slice(0, at).split(":")[0] ?? "";
  return `${user}@${jid.slice(at + 1)}`.toLowerCase();
}

/** Digits of a phone JID ("974...@s.whatsapp.net" -> "974..."), or undefined for anything else. */
export function phoneFromPnJid(jid: string | undefined): string | undefined {
  if (!jid) return undefined;
  const n = normalizeJid(jid);
  const match = /^(\d{6,15})@s\.whatsapp\.net$/.exec(n);
  return match?.[1];
}

export function phoneToJid(phone: string): string {
  return `${phone}@s.whatsapp.net`;
}

/** Messages sent while the bot was offline older than this are not picked up on reconnect. */
export const OFFLINE_MESSAGE_MAX_AGE_MS = 14 * 24 * 60 * 60_000;

/**
 * A message WhatsApp delivered late (sent while the bot was offline): recent enough
 * to handle? `timestamp` is WhatsApp's send time in seconds (a number or a Long).
 * No time at all: handle it. Pure.
 */
export function isRecentIncoming(timestamp: unknown, nowMs: number): boolean {
  if (timestamp === null || timestamp === undefined) return true;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return true;
  return nowMs - seconds * 1000 <= OFFLINE_MESSAGE_MAX_AGE_MS;
}
