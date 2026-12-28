// The real WhatsApp connection, using Baileys 7. This is the only file that
// imports Baileys. It turns Baileys events into our own small event types
// (see whatsapp.ts) and handles QR login, saving the login, and reconnecting.
import makeWASocket, {
  Browsers,
  areJidsSameUser,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  WAMessageStatus,
  normalizeMessageContent,
  useMultiFileAuthState,
  type WAMessageKey,
  type WASocket,
} from "baileys";
import { mkdirSync, rmSync } from "node:fs";
import qrcode from "qrcode-terminal";
import type { Logger } from "../logger.ts";
import { decideReconnect } from "./reconnect.ts";
import { ReconnectTimer } from "./reconnect-timer.ts";
import { isRecentIncoming, type GroupInfo, type LinkState, type LinkStatus, type Person, type RequestActionResult, type WhatsApp, type WhatsAppEvents } from "./whatsapp.ts";

export interface BaileysOptions {
  authDir: string;
  logger: Logger;
  events?: Partial<WhatsAppEvents>;
  /** Baileys is very chatty. "warn" by default; "debug" or "trace" to see everything. */
  baileysLogLevel?: string;
  /** Called with every raw Baileys event. Used by `npm run log-events`. */
  onRawEvent?: (name: string, payload: unknown) => void;
  /** Called when the connection stops for good (logged out, replaced, banned). */
  onStopped?: (reason: string) => void;
}

export class BaileysWhatsApp implements WhatsApp {
  private sock: WASocket | undefined;
  private connected = false;
  private failedAttempts = 0;
  private stopped = false;
  /**
   * Counts connects. A connect waits on the network before it opens a socket; if a
   * newer connect, a stop or an unlink starts meanwhile, the older one gives up, so
   * there are never two sockets on one login (WhatsApp would answer 440 "replaced").
   */
  private generation = 0;
  /** The automatic reconnect waiting after a close; cancelled by any manual connect or stop. */
  private readonly retry = new ReconnectTimer();
  private status: LinkStatus = { state: "connecting", since: new Date().toISOString() };
  private readonly baileysLogger: Logger;
  private readonly opts: BaileysOptions;

  constructor(opts: BaileysOptions) {
    this.opts = opts;
    this.baileysLogger = opts.logger.child({ module: "baileys" }, { level: opts.baileysLogLevel ?? "warn" });
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    this.retry.cancel();
    this.connected = false;
    await this.sock?.end(undefined);
  }

  isConnected(): boolean {
    return this.connected;
  }

  linkStatus(): LinkStatus {
    return { ...this.status };
  }

  private setState(state: LinkState, extra: Partial<LinkStatus> = {}): void {
    const keep = state === this.status.state ? this.status : { state, since: new Date().toISOString() };
    // The QR and pairing code only make sense while waiting for a link.
    this.status = { state, since: keep.since, ...(state === "waiting_for_link" ? { pairingCode: this.status.pairingCode } : {}), ...extra };
  }

  async requestPairingCode(phoneDigits: string): Promise<string> {
    if (!this.sock || this.status.state !== "waiting_for_link") {
      throw new Error("A pairing code can only be requested while the bot is waiting to be linked.");
    }
    const code = await this.sock.requestPairingCode(phoneDigits);
    this.status = { ...this.status, pairingCode: code };
    return code;
  }

  async unlink(): Promise<void> {
    const { logger } = this.opts;
    this.stopped = true; // ignore the close events that logout and end cause
    this.generation++; // a connect still starting gives up
    this.retry.cancel();
    if (this.sock && this.connected) {
      try {
        await this.sock.logout("Unlinked from the Bawwab dashboard");
      } catch (err) {
        logger.warn({ err: err instanceof Error ? err.message : String(err) }, "logout failed, deleting the login anyway");
      }
    }
    await this.sock?.end(undefined).catch(() => undefined);
    this.sock = undefined;
    this.connected = false;
    // Delete the saved login (data/auth/), then recreate the empty folder, owner-only.
    rmSync(this.opts.authDir, { recursive: true, force: true });
    mkdirSync(this.opts.authDir, { recursive: true, mode: 0o700 });
    logger.info("WhatsApp unlinked and login deleted; waiting for a new link");
    this.failedAttempts = 0;
    this.stopped = false;
    this.setState("connecting");
    await this.connect();
  }

  async reconnect(): Promise<void> {
    this.stopped = true;
    this.generation++; // a connect still starting gives up
    this.retry.cancel();
    await this.sock?.end(undefined).catch(() => undefined);
    this.sock = undefined;
    this.connected = false;
    this.failedAttempts = 0;
    this.stopped = false;
    this.setState("connecting");
    await this.connect();
  }

  ownJids(): string[] {
    const user = this.sock?.user;
    return [user?.id, user?.lid, user?.phoneNumber]
      .filter((j): j is string => !!j)
      .map((j) => jidNormalizedUser(j));
  }

  async sendText(toJid: string, text: string): Promise<void> {
    await this.requireSocket().sendMessage(toJid, { text });
  }

  async sendTyping(toJid: string, typing: boolean): Promise<void> {
    await this.requireSocket().sendPresenceUpdate(typing ? "composing" : "paused", toJid);
  }

  async markRead(ref: unknown): Promise<void> {
    await this.requireSocket().readMessages([ref as WAMessageKey]);
  }

  async listJoinRequests(groupJid: string): Promise<Person[]> {
    const rows = await this.requireSocket().groupRequestParticipantsList(groupJid);
    this.opts.logger.debug({ count: rows.length }, "join request list");
    return rows
      .filter((r) => !!r.jid)
      .map((r) => ({ jid: jidNormalizedUser(r.jid), altJid: r.phone_number ? jidNormalizedUser(r.phone_number) : undefined }));
  }

  async listGroupMembers(groupJid: string): Promise<Person[]> {
    const meta = await this.requireSocket().groupMetadata(groupJid);
    return meta.participants.map((p) => ({
      jid: jidNormalizedUser(p.id),
      altJid: p.phoneNumber ? jidNormalizedUser(p.phoneNumber) : p.lid ? jidNormalizedUser(p.lid) : undefined,
    }));
  }

  async updateJoinRequest(
    groupJid: string,
    requesterJid: string,
    action: "approve" | "reject",
  ): Promise<RequestActionResult> {
    const sock = this.requireSocket();
    let error: string;
    try {
      const results = await sock.groupRequestParticipantsUpdate(groupJid, [requesterJid], action);
      const status = results[0]?.status;
      if (status === "200") return { ok: true };
      error = `WhatsApp answered with code ${status ?? "(none)"}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    // Find out whether the request still exists, so we can tell "gone" from other errors.
    let gone = false;
    try {
      const pending = await this.listJoinRequests(groupJid);
      gone = !pending.some((p) => areJidsSameUser(p.jid, requesterJid) || areJidsSameUser(p.altJid, requesterJid));
    } catch {
      // Could not check. Report the original error.
    }
    return { ok: false, gone, error };
  }

  async createLabel(id: string, name: string, color: number): Promise<void> {
    // A label edit isn't tied to a chat: Baileys only needs its ID.
    await this.requireSocket().addLabel("", { id, name, color, deleted: false });
  }

  async setChatLabel(chatJid: string, labelId: string, on: boolean): Promise<void> {
    const sock = this.requireSocket();
    if (on) await sock.addChatLabel(chatJid, labelId);
    else await sock.removeChatLabel(chatJid, labelId);
  }

  async phoneForJid(jid: string): Promise<string | undefined> {
    if (isPnUser(jid)) return jidDecode(jid)?.user;
    if (isLidUser(jid)) {
      const pn = await this.sock?.signalRepository.lidMapping.getPNForLID(jid);
      if (pn) return jidDecode(pn)?.user;
    }
    return undefined;
  }

  async listGroups(): Promise<GroupInfo[]> {
    const sock = this.requireSocket();
    const groups = await sock.groupFetchAllParticipating();
    const me = sock.user;
    const isMe = (jid: string | undefined) =>
      !!jid && (areJidsSameUser(jid, me?.id) || areJidsSameUser(jid, me?.lid) || areJidsSameUser(jid, me?.phoneNumber));
    return Object.values(groups).map((g) => ({
      jid: g.id,
      name: g.subject,
      size: g.participants.length,
      botIsAdmin: g.participants.some((p) => !!p.admin && (isMe(p.id) || isMe(p.phoneNumber) || isMe(p.lid))),
      approvalRequired: !!g.joinApprovalMode,
    }));
  }

  private requireSocket(): WASocket {
    if (!this.sock || !this.connected) throw new Error("WhatsApp is not connected right now.");
    return this.sock;
  }

  private async connect(): Promise<void> {
    const { logger } = this.opts;
    this.retry.cancel();
    const generation = ++this.generation;
    const outdated = () => generation !== this.generation || this.stopped;
    // Never two sockets at once: close any previous one first (its events are ignored).
    const previous = this.sock;
    this.sock = undefined;
    await previous?.end(undefined).catch(() => undefined);
    if (outdated()) return;
    const { state, saveCreds } = await useMultiFileAuthState(this.opts.authDir);
    if (outdated()) return;
    const { version, error } = await fetchLatestBaileysVersion();
    if (outdated()) return;
    if (error) logger.warn("Could not fetch the latest WhatsApp Web version, using the one bundled with Baileys.");

    const sock = makeWASocket({
      version,
      logger: this.baileysLogger,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, this.baileysLogger) },
      browser: Browsers.ubuntu("Chrome"),
      // Don't show as "online": the phone keeps getting notifications, and it looks less like a bot.
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldIgnoreJid: (jid) => isJidBroadcast(jid) || isJidNewsletter(jid),
    });
    this.sock = sock;

    sock.ev.process(async (events) => {
      if (sock !== this.sock) return; // events from an old socket after a reconnect

      if (this.opts.onRawEvent) {
        for (const [name, payload] of Object.entries(events)) this.opts.onRawEvent(name, payload);
      }

      if (events["creds.update"]) await this.safely("saving the WhatsApp login", () => saveCreds());

      const update = events["connection.update"];
      if (update) {
        if (update.qr) {
          // A QR means the connection works; we're just not linked yet.
          this.failedAttempts = 0;
          this.setState("waiting_for_link", { qr: update.qr });
          this.showQr(update.qr);
        }
        if (update.isNewLogin) await this.safely("onNewLink", () => this.opts.events?.onNewLink?.());
        if (update.connection === "open") {
          this.connected = true;
          this.failedAttempts = 0;
          this.setState("connected");
          // Not the number itself: logs never hold phone numbers.
          logger.info("WhatsApp connected");
          await this.safely("onConnected", () => this.opts.events?.onConnected?.());
        }
        if (update.connection === "close") this.onClose(update.lastDisconnect?.error);
        // WhatsApp's reach-out lock (463): new contacts are blocked until a time.
        const lock = update.reachoutTimeLock;
        if (lock) {
          await this.safely("onReachoutLock", () =>
            this.opts.events?.onReachoutLock?.({ active: !!lock.isActive, endsAt: lock.timeEnforcementEnds ? new Date(lock.timeEnforcementEnds) : undefined }),
          );
        }
      }

      // A message we sent came back with error 463: also a reach-out lock (Baileys then asks for the end time).
      const statusUpdates = events["messages.update"];
      if (statusUpdates) {
        for (const u of statusUpdates) {
          if (u.key.fromMe && u.update.status === WAMessageStatus.ERROR && u.update.messageStubParameters?.[0] === "463") {
            await this.safely("onReachoutLock", () => this.opts.events?.onReachoutLock?.({ active: true }));
          }
        }
      }

      // Chat labels created, renamed or deleted (WhatsApp Business), so the bot knows which exist.
      const labelEdit = events["labels.edit"];
      if (labelEdit) {
        await this.safely("onLabelEdit", () =>
          this.opts.events?.onLabelEdit?.({ id: labelEdit.id, name: labelEdit.name, deleted: labelEdit.deleted }),
        );
      }

      const join = events["group.join-request"];
      if (join) {
        // No phone number in the logs: whether WhatsApp gave one is enough.
        logger.info({ group: join.id, hasPhone: !!join.participantPn, action: join.action }, "join request event");
        await this.safely("onJoinRequest", () =>
          this.opts.events?.onJoinRequest?.({
            groupJid: join.id,
            requesterJid: jidNormalizedUser(join.participant),
            phoneJid: join.participantPn ? jidNormalizedUser(join.participantPn) : undefined,
            action: join.action,
          }),
        );
      }

      const participants = events["group-participants.update"];
      if (participants && participants.action === "add") {
        await this.safely("onParticipantsAdded", () =>
          this.opts.events?.onParticipantsAdded?.({
            groupJid: participants.id,
            participants: participants.participants.map((p) => ({
              jid: jidNormalizedUser(p.id),
              altJid: p.phoneNumber ? jidNormalizedUser(p.phoneNumber) : p.lid ? jidNormalizedUser(p.lid) : undefined,
            })),
          }),
        );
      }

      // New messages come as "notify". Messages sent while the bot was offline come
      // as "append" when it reconnects: those count too (a repeat is ignored later).
      const upsert = events["messages.upsert"];
      if (upsert && (upsert.type === "notify" || upsert.type === "append")) {
        for (const msg of upsert.messages) {
          const from = msg.key.remoteJid;
          // Only private text messages from other people.
          if (!from || msg.key.fromMe) continue;
          if (upsert.type === "append" && !isRecentIncoming(msg.messageTimestamp, Date.now())) continue;
          if (isJidGroup(from) || isJidBroadcast(from) || isJidStatusBroadcast(from) || isJidNewsletter(from)) continue;
          const content = normalizeMessageContent(msg.message);
          const text = content?.conversation ?? content?.extendedTextMessage?.text;
          if (typeof text !== "string" || text.length === 0) continue; // media, reactions, stubs...
          const alt = msg.key.remoteJidAlt;
          await this.safely("onText", () =>
            this.opts.events?.onText?.({
              fromJid: jidNormalizedUser(from),
              altJid: alt ? jidNormalizedUser(alt) : undefined,
              text,
              ref: msg.key,
              id: msg.key.id ?? undefined,
            }),
          );
        }
      }
    });
  }

  private onClose(error: unknown): void {
    this.connected = false;
    if (this.stopped) return;
    const statusCode = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
    void this.safely("onDisconnected", () => this.opts.events?.onDisconnected?.(statusCode));
    const decision = decideReconnect(statusCode, this.failedAttempts);
    if (decision.action === "stop") {
      this.stopped = true;
      this.setState(statusCode === 401 ? "logged_out" : "stopped", { reason: decision.reason });
      this.opts.logger.error({ statusCode }, decision.reason);
      this.opts.onStopped?.(decision.reason);
      return;
    }
    this.failedAttempts++;
    // Stay on "waiting for link" across QR refreshes, so the page doesn't flicker.
    if (this.status.state !== "waiting_for_link") this.setState("connecting");
    this.opts.logger.warn({ statusCode, retryInMs: decision.delayMs }, "WhatsApp connection closed, reconnecting");
    this.retry.schedule(decision.delayMs, () => {
      if (this.stopped) return;
      this.connect().catch((err: unknown) => {
        this.opts.logger.error({ err }, "reconnect failed");
        this.onClose(undefined);
      });
    });
  }

  private showQr(qr: string): void {
    console.log("\nScan this QR code with the bot's phone: WhatsApp > Settings > Linked devices > Link a device\n");
    qrcode.generate(qr, { small: true });
  }

  private async safely(what: string, fn: () => unknown): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.opts.logger.error({ err }, `error in ${what}`);
    }
  }
}
