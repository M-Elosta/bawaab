// Sends alerts to an ntfy topic or any webhook: WhatsApp disconnected for more
// than 10 minutes, logged out, a group lost admin or approval, messages failing.
// Each alert is sent once when it starts; it can be sent again after it cleared.
import { MAX_SEND_ATTEMPTS } from "./bot/outbox.ts";
import type { WhatsApp } from "./bot/whatsapp.ts";
import { activeAlerts, newAlerts, type AlertState } from "./core/alerts.ts";
import type { Repo } from "./db/queries.ts";
import type { Logger } from "./logger.ts";
import type { Settings } from "./settings.ts";

export type Poster = (url: string, text: string) => Promise<void>;

/** POST the alert as plain text. ntfy shows the Title header as the notification title. */
export const postAlert: Poster = async (url, text) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "text/plain; charset=utf-8", Title: "Bawwab" },
    body: text,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`the alert URL answered ${res.status}`);
};

const GROUP_CHECK_MS = 15 * 60_000;

export class AlertMonitor {
  private readonly deps: { repo: Repo; wa: WhatsApp; settings: Settings; logger: Logger; post?: Poster };
  private groupsSeen: AlertState["groups"];
  private groupsCheckedAt = 0;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: { repo: Repo; wa: WhatsApp; settings: Settings; logger: Logger; post?: Poster }) {
    this.deps = deps;
  }

  /** One check. Returns the alerts sent, for tests. */
  async tick(): Promise<string[]> {
    const { repo, wa, settings, logger } = this.deps;
    const url = settings.alertUrl();
    if (!url) return [];
    const now = repo.now();

    // Group health is a WhatsApp query: at most every 15 minutes, and only when connected.
    if (wa.isConnected() && now.getTime() - this.groupsCheckedAt >= GROUP_CHECK_MS) {
      try {
        const listed = await wa.listGroups();
        this.groupsSeen = settings.groups.enabled().map((g) => {
          const info = listed.find((x) => x.jid === g.jid);
          return { jid: g.jid, name: info?.name ?? g.name, botIsAdmin: !!info?.botIsAdmin, approvalRequired: !!info?.approvalRequired, present: !!info };
        });
        this.groupsCheckedAt = now.getTime();
      } catch (err) {
        logger.warn({ err }, "alert check: could not list groups");
      }
    }

    const active = activeAlerts({
      now,
      link: wa.linkStatus(),
      groups: this.groupsSeen,
      failedMessages: repo.countFailed(MAX_SEND_ATTEMPTS),
    });
    let previous: string[] = [];
    try {
      previous = JSON.parse(repo.getMeta("alerts_active") ?? "[]") as string[];
    } catch {
      previous = [];
    }
    const sent: string[] = [];
    const stillUnsent: string[] = [];
    for (const alert of newAlerts(active, previous)) {
      try {
        await (this.deps.post ?? postAlert)(url, alert.text);
        sent.push(alert.text);
        logger.info({ alert: alert.key }, "alert sent");
      } catch (err) {
        stillUnsent.push(alert.key); // try again next minute
        logger.warn({ err: err instanceof Error ? err.message : String(err), alert: alert.key }, "could not send alert");
      }
    }
    repo.setMeta("alerts_active", JSON.stringify(active.map((a) => a.key).filter((k) => !stillUnsent.includes(k))));
    return sent;
  }

  start(): void {
    const check = () => {
      this.tick().catch((err: unknown) => this.deps.logger.error({ err }, "alert check failed"));
    };
    this.timer = setInterval(check, 60_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
