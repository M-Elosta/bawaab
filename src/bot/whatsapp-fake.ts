// A pretend WhatsApp for tests and the review demo. Never touches the network.
import type { GroupInfo, Person, RequestActionResult, WhatsApp } from "./whatsapp.ts";
import { normalizeJid, phoneFromPnJid } from "./whatsapp.ts";

export class FakeWhatsApp implements WhatsApp {
  connected = true;
  sent: { to: string; text: string }[] = [];
  /** Pending join requests, as WhatsApp would list them. */
  pending: Person[] = [];
  /** Current group members. */
  members: Person[] = [];
  /** LID -> phone digits that the fake "knows". */
  phones = new Map<string, string>();
  groups: GroupInfo[] = [];
  updates: { groupJid: string; requesterJid: string; action: "approve" | "reject" }[] = [];
  /** Results to return from the next updateJoinRequest calls, before the default behavior. */
  queuedResults: RequestActionResult[] = [];
  /** Make the next sendText calls throw this message. */
  failSends = 0;
  own = ["97400000000@s.whatsapp.net"];

  isConnected(): boolean {
    return this.connected;
  }

  async sendText(toJid: string, text: string): Promise<void> {
    if (!this.connected) throw new Error("WhatsApp is not connected right now.");
    if (this.failSends > 0) {
      this.failSends--;
      throw new Error("fake send failure");
    }
    this.sent.push({ to: toJid, text });
  }

  async listJoinRequests(): Promise<Person[]> {
    if (!this.connected) throw new Error("WhatsApp is not connected right now.");
    return [...this.pending];
  }

  async listGroupMembers(): Promise<Person[]> {
    if (!this.connected) throw new Error("WhatsApp is not connected right now.");
    return [...this.members];
  }

  async updateJoinRequest(groupJid: string, requesterJid: string, action: "approve" | "reject"): Promise<RequestActionResult> {
    if (!this.connected) throw new Error("WhatsApp is not connected right now.");
    this.updates.push({ groupJid, requesterJid, action });
    const queued = this.queuedResults.shift();
    if (queued) return queued;
    const target = normalizeJid(requesterJid);
    const index = this.pending.findIndex((p) => normalizeJid(p.jid) === target || (p.altJid && normalizeJid(p.altJid) === target));
    if (index === -1) return { ok: false, gone: true, error: "request not found" };
    const [person] = this.pending.splice(index, 1);
    if (action === "approve" && person) this.members.push(person);
    return { ok: true };
  }

  async phoneForJid(jid: string): Promise<string | undefined> {
    return phoneFromPnJid(jid) ?? this.phones.get(normalizeJid(jid));
  }

  async listGroups(): Promise<GroupInfo[]> {
    return [...this.groups];
  }

  ownJids(): string[] {
    return this.own;
  }
}
