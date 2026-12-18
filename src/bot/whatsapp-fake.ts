// A pretend WhatsApp for tests and the review demo. Never touches the network.
import type { GroupInfo, LinkStatus, Person, RequestActionResult, WhatsApp } from "./whatsapp.ts";
import { normalizeJid, phoneFromPnJid } from "./whatsapp.ts";

export class FakeWhatsApp implements WhatsApp {
  connected = true;
  sent: { to: string; text: string }[] = [];
  /** "typing..." on and off, in order. */
  typing: { to: string; on: boolean }[] = [];
  /** Messages marked as read. */
  reads: unknown[] = [];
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
  /** Set to change what linkStatus() reports when not connected. */
  status: LinkStatus = { state: "waiting_for_link", since: "2026-12-01T00:00:00.000Z", qr: "2@fake-qr-for-tests" };
  pairingRequests: string[] = [];
  unlinkCalls = 0;
  reconnectCalls = 0;
  /** Chat labels created, by ID. */
  labels = new Map<string, { name: string; color: number }>();
  /** Labels on each chat: chat JID -> label IDs. */
  chatLabels = new Map<string, Set<string>>();
  /** Every label call, in order: "create 1000", "add 1000 <jid>", "remove 1000 <jid>". */
  labelCalls: string[] = [];
  /** Make the next label calls throw (an account that isn't a Business account, say). */
  failLabels = 0;

  isConnected(): boolean {
    return this.connected;
  }

  linkStatus(): LinkStatus {
    return this.connected ? { state: "connected", since: this.status.since } : { ...this.status };
  }

  async requestPairingCode(phoneDigits: string): Promise<string> {
    if (this.connected || this.status.state !== "waiting_for_link") throw new Error("not waiting for a link");
    this.pairingRequests.push(phoneDigits);
    this.status = { ...this.status, pairingCode: "ABCD1234" };
    return "ABCD1234";
  }

  async unlink(): Promise<void> {
    this.unlinkCalls++;
    this.connected = false;
    this.own = [];
    this.status = { state: "waiting_for_link", since: this.status.since, qr: "2@fresh-fake-qr" };
  }

  async reconnect(): Promise<void> {
    this.reconnectCalls++;
    this.connected = true;
  }

  async sendText(toJid: string, text: string): Promise<void> {
    if (!this.connected) throw new Error("WhatsApp is not connected right now.");
    if (this.failSends > 0) {
      this.failSends--;
      throw new Error("fake send failure");
    }
    this.sent.push({ to: toJid, text });
  }

  async sendTyping(toJid: string, on: boolean): Promise<void> {
    this.typing.push({ to: toJid, on });
  }

  async markRead(ref: unknown): Promise<void> {
    this.reads.push(ref);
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

  async createLabel(id: string, name: string, color: number): Promise<void> {
    this.labelCall(`create ${id}`);
    this.labels.set(id, { name, color });
  }

  async setChatLabel(chatJid: string, labelId: string, on: boolean): Promise<void> {
    this.labelCall(`${on ? "add" : "remove"} ${labelId} ${chatJid}`);
    const set = this.chatLabels.get(chatJid) ?? new Set<string>();
    if (on) set.add(labelId);
    else set.delete(labelId);
    this.chatLabels.set(chatJid, set);
  }

  /** Names of the labels on a chat. */
  labelsOn(chatJid: string): string[] {
    return [...(this.chatLabels.get(chatJid) ?? [])].map((id) => this.labels.get(id)?.name ?? id);
  }

  private labelCall(call: string): void {
    if (!this.connected) throw new Error("WhatsApp is not connected right now.");
    if (this.failLabels > 0) {
      this.failLabels--;
      throw new Error("fake label failure");
    }
    this.labelCalls.push(call);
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
