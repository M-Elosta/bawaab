// Which alerts should be active right now. Pure: no I/O.
// An alert is sent once when it becomes active, and can be sent again only after it cleared.
import type { LinkState } from "../bot/whatsapp.ts";

export interface AlertState {
  now: Date;
  link: { state: LinkState; since: string };
  /** Enabled groups as last seen in WhatsApp (undefined = not checked). */
  groups?: { jid: string; name: string; botIsAdmin: boolean; approvalRequired: boolean; present: boolean }[] | undefined;
  /** Messages the outbox gave up on. */
  failedMessages: number;
}

export interface Alert {
  key: string;
  text: string;
}

export const DISCONNECTED_ALERT_MINUTES = 10;

export function activeAlerts(s: AlertState): Alert[] {
  const out: Alert[] = [];
  if (s.link.state === "logged_out") {
    out.push({ key: "logged_out", text: "Bawwab: WhatsApp logged the bot out. Link it again on the dashboard's WhatsApp page." });
  } else if (s.link.state !== "connected") {
    const minutes = (s.now.getTime() - new Date(s.link.since).getTime()) / 60_000;
    if (minutes > DISCONNECTED_ALERT_MINUTES) {
      out.push({ key: "disconnected", text: `Bawwab: WhatsApp has been disconnected for more than ${DISCONNECTED_ALERT_MINUTES} minutes.` });
    }
  }
  for (const g of s.groups ?? []) {
    if (!g.present) out.push({ key: `gone:${g.jid}`, text: `Bawwab: the bot is no longer in the group "${g.name}".` });
    else {
      if (!g.botIsAdmin) out.push({ key: `admin:${g.jid}`, text: `Bawwab: the bot is no longer an admin of "${g.name}", so it can't approve or reject.` });
      if (!g.approvalRequired) out.push({ key: `approval:${g.jid}`, text: `Bawwab: "Approve new participants" is off in "${g.name}", so people join without screening.` });
    }
  }
  if (s.failedMessages > 0) out.push({ key: `failed:${s.failedMessages}`, text: `Bawwab: ${s.failedMessages} message(s) failed to send. See the Status page.` });
  return out;
}

/** Alerts that just became active (not in the previously active set). */
export function newAlerts(active: readonly Alert[], previousKeys: readonly string[]): Alert[] {
  return active.filter((a) => !previousKeys.includes(a.key));
}
