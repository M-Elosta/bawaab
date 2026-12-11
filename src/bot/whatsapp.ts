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

export type RequestActionResult =
  | { ok: true }
  | { ok: false; gone: boolean; error: string };

export interface WhatsAppEvents {
  onJoinRequest(event: JoinRequestEvent): void | Promise<void>;
  onText(message: IncomingText): void | Promise<void>;
  onParticipantsAdded(event: ParticipantsAddedEvent): void | Promise<void>;
  onConnected(): void | Promise<void>;
}

export interface WhatsApp {
  isConnected(): boolean;
  sendText(toJid: string, text: string): Promise<void>;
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
