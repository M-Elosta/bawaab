// The dashboard: routes, CSRF check, security headers.
import { serve, type ServerType } from "@hono/node-server";
import { Hono, type Context } from "hono";
import type { Bot } from "../bot/handlers.ts";
import QRCode from "qrcode";
import { MAX_SEND_ATTEMPTS, sentTodayCount } from "../bot/outbox.ts";
import { phoneFromPnJid, type GroupInfo, type WhatsApp } from "../bot/whatsapp.ts";
import { maskPhone, type Config } from "../config.ts";
import { normalizePhone } from "../core/blacklist.ts";
import { formatLocal, localDate, nextDate } from "../core/time.ts";
import { fajrTime, nextDailyRun } from "../scheduler/fajr.ts";
import type { Settings } from "../settings.ts";
import { isBlacklistKind, normalizeBlacklistValue } from "../core/blacklist.ts";
import { availableActions, DASHBOARD_ACTIONS, isDashboardAction, isState, type DashboardAction, type State } from "../core/states.ts";
import { TransitionError, type Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import {
  pairCodePage,
  pairFormPage,
  settingsConfirmPage,
  settingsPage,
  statusPage,
  whatsappConfirmPage,
  whatsappPage,
  type GroupCheck,
  type WhatsAppAction,
} from "./views-admin.ts";
import {
  applicationPage,
  blacklistConfirmRemovePage,
  blacklistPage,
  confirmPage,
  errorPage,
  homePage,
  type PageContext,
} from "./views.ts";

export interface WebDeps {
  repo: Repo;
  bot: Bot;
  wa: WhatsApp;
  settings: Settings;
  config: Pick<Config, "TZ" | "DIRECTORY_LOOKUP_URL" | "LAT" | "LNG" | "FAJR_OFFSET_MINUTES" | "MAX_MESSAGES_PER_DAY">;
  logger: Logger;
}

const MAX_NOTE = 1000;

const DONE_MESSAGES: Record<string, string> = {
  approve: "Approved. They are being added to the group.",
  reject: "Rejected.",
  reject_blacklist: "Rejected and blacklisted.",
  flag: "Flagged for Mo.",
  added: "Added to the blacklist.",
  saved: "Settings saved.",
  unlink: "Unlinked. Scan the new QR code to link a phone.",
  reconnect: "Reconnecting...",
  removed: "Removed from the blacklist.",
};

/**
 * CSRF protection. There is no login, so any website open in the reviewer's
 * browser could try to POST here. Browsers say where a request came from:
 * only accept POSTs from our own pages.
 */
export function isSameOrigin(headers: { secFetchSite?: string | undefined; origin?: string | undefined; host?: string | undefined }): boolean {
  if (headers.secFetchSite) return headers.secFetchSite === "same-origin";
  if (!headers.origin || !headers.host) return false;
  try {
    return new URL(headers.origin).host === headers.host;
  } catch {
    return false;
  }
}

function parseId(value: string | undefined): number | undefined {
  return value && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
}

function str(value: unknown, max = 2000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function parseActor(value: unknown): "mo" | "claude" | undefined {
  return value === "mo" || value === "claude" ? value : undefined;
}

export function directoryUrl(template: string | undefined, andrewId: string | null): string | undefined {
  if (!template || !andrewId) return undefined;
  return template.replaceAll("{ANDREW_ID}", encodeURIComponent(andrewId));
}

export function createApp(deps: WebDeps): Hono {
  const { repo, bot, wa, settings, config, logger } = deps;
  const app = new Hono();
  const ctx = (): PageContext => ({ tz: config.TZ, whatsappConnected: wa.isConnected() });

  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const ok = isSameOrigin({
        secFetchSite: c.req.header("sec-fetch-site"),
        origin: c.req.header("origin"),
        host: c.req.header("host"),
      });
      if (!ok) {
        logger.warn({ path: c.req.path, origin: c.req.header("origin") }, "refused cross-site POST");
        return c.text("Forbidden: this request did not come from the Bawwab dashboard.", 403);
      }
    }
    await next();
    // Defense in depth: even if something slipped through escaping, no script may run.
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
  });

  app.onError((err, c) => {
    logger.error({ err, path: c.req.path }, "dashboard error");
    return c.html(errorPage(ctx(), "Something went wrong", "The server hit an unexpected error. Details are in the logs."), 500);
  });

  app.notFound((c) => c.html(errorPage(ctx(), "Not found", "There is no page here.", { href: "/", label: "Go to the applications list" }), 404));

  // ── Applications ───────────────────────────────────────────────────────────

  app.get("/", (c) => {
    const tabParam = c.req.query("tab") ?? "NEEDS_REVIEW";
    const tab: State | "ALL" = tabParam === "ALL" ? "ALL" : isState(tabParam) ? tabParam : "NEEDS_REVIEW";
    return c.html(
      homePage(ctx(), {
        tab,
        counts: repo.countByState(),
        applications: tab === "ALL" ? repo.listApplications() : repo.listApplications(tab),
      }),
    );
  });

  const showApplication = (c: Context, id: number, extra: { notice?: string; error?: string } = {}, status: 200 | 400 | 409 | 502 = 200) => {
    const application = repo.getApplication(id);
    if (!application) return c.html(errorPage(ctx(), "Not found", `There is no application #${id}.`, { href: "/", label: "Back to applications" }), 404);
    return c.html(
      applicationPage(ctx(), {
        app: application,
        events: repo.listEvents(id),
        actions: availableActions(application.state),
        directoryUrl: directoryUrl(config.DIRECTORY_LOOKUP_URL, application.andrewId),
        ...extra,
      }),
      status,
    );
  };

  app.get("/applications/:id", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === undefined) return c.notFound();
    const done = c.req.query("done");
    return showApplication(c, id, done && DONE_MESSAGES[done] ? { notice: DONE_MESSAGES[done] } : {});
  });

  app.get("/applications/:id/confirm", (c) => {
    const id = parseId(c.req.param("id"));
    if (id === undefined) return c.notFound();
    const application = repo.getApplication(id);
    if (!application) return c.notFound();
    const back = { href: `/applications/${id}`, label: `Back to application #${id}` };
    const action = c.req.query("action");
    const actor = parseActor(c.req.query("actor"));
    if (!isDashboardAction(action)) return c.html(errorPage(ctx(), "Unknown action", "That action does not exist.", back), 400);
    if (!actor) return c.html(errorPage(ctx(), "Choose who is acting", "Pick Mo or Claude under \"Acting as\" before choosing an action.", back), 400);
    if (!availableActions(application.state).includes(action)) {
      return c.html(errorPage(ctx(), "Not possible", `This application is ${application.state}; that action is not available.`, back), 409);
    }
    return c.html(confirmPage(ctx(), { app: application, action, actor, note: str(c.req.query("note"), MAX_NOTE) }));
  });

  app.post("/applications/:id/action", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === undefined) return c.notFound();
    const application = repo.getApplication(id);
    if (!application) return c.notFound();
    const body = await c.req.parseBody();
    const action = body.action;
    const actor = parseActor(body.actor);
    const note = str(body.note, MAX_NOTE) || null;
    if (!isDashboardAction(action)) return showApplication(c, id, { error: "Unknown action. Nothing was changed." }, 400);
    if (!actor) return showApplication(c, id, { error: "Choose Mo or Claude under \"Acting as\". Nothing was changed." }, 400);
    if (!availableActions(application.state).includes(action)) {
      return showApplication(c, id, { error: `This application is ${application.state}; that action is not available. Nothing was changed.` }, 409);
    }

    const result = await performAction(deps, id, action, actor, note);
    if (result.ok) return c.redirect(`/applications/${id}?done=${action}`, 303);
    return showApplication(c, id, { error: result.error }, result.status);
  });

  // ── Blacklist ──────────────────────────────────────────────────────────────

  app.get("/blacklist", (c) => {
    const done = c.req.query("done");
    return c.html(blacklistPage(ctx(), { entries: repo.listBlacklist(), notice: done ? DONE_MESSAGES[done] : undefined }));
  });

  app.post("/blacklist", async (c) => {
    const body = await c.req.parseBody();
    const kind = body.kind;
    const actor = parseActor(body.actor);
    const reason = str(body.reason, 300) || null;
    const fail = (error: string) => c.html(blacklistPage(ctx(), { entries: repo.listBlacklist(), error }), 400);
    if (!isBlacklistKind(kind)) return fail("Choose a kind: phone number or Andrew ID.");
    if (!actor) return fail("Choose Mo or Claude under \"Acting as\".");
    const value = normalizeBlacklistValue(kind, str(body.value, 100));
    if (!value) {
      return fail(kind === "phone" ? "That is not a valid phone number. Use digits with the country code, e.g. 97412345678." : "That is not a valid Andrew ID.");
    }
    if (!repo.addBlacklist(kind, value, reason)) return fail(`${value} is already on the blacklist.`);
    repo.addEvent(null, actor, "blacklist_add", `${kind} ${value}${reason ? `: ${reason}` : ""}`);
    return c.redirect("/blacklist?done=added", 303);
  });

  app.get("/blacklist/:id/confirm-remove", (c) => {
    const id = parseId(c.req.param("id"));
    const entry = id === undefined ? undefined : repo.getBlacklistEntry(id);
    if (!entry) return c.notFound();
    return c.html(blacklistConfirmRemovePage(ctx(), entry));
  });

  app.post("/blacklist/:id/remove", async (c) => {
    const id = parseId(c.req.param("id"));
    const entry = id === undefined ? undefined : repo.getBlacklistEntry(id);
    if (!entry) return c.notFound();
    const actor = parseActor((await c.req.parseBody()).actor);
    if (!actor) {
      return c.html(errorPage(ctx(), "Choose who is acting", "Pick Mo or Claude under \"Acting as\".", { href: `/blacklist/${entry.id}/confirm-remove`, label: "Back" }), 400);
    }
    repo.removeBlacklist(entry.id);
    repo.addEvent(null, actor, "blacklist_remove", `${entry.kind} ${entry.value}`);
    return c.redirect("/blacklist?done=removed", 303);
  });


  // ── Status, WhatsApp link, settings (Mo only: see REVIEW.md) ───────────────

  // Asking WhatsApp for the group list is a network query: cache it for a minute.
  let groupCache: { at: number; groups: GroupInfo[] } | undefined;
  const loadGroups = async (force = false): Promise<{ groups?: GroupInfo[]; error?: string }> => {
    if (!wa.isConnected()) return { error: "WhatsApp is not connected, so the group can't be checked right now." };
    if (!force && groupCache && Date.now() - groupCache.at < 60_000) return { groups: groupCache.groups };
    try {
      const groups = (await wa.listGroups()).sort((a, b) => a.name.localeCompare(b.name));
      groupCache = { at: Date.now(), groups };
      return { groups };
    } catch (err) {
      logger.warn({ err }, "could not list groups");
      return { error: "Could not get the group list from WhatsApp. Try again in a minute." };
    }
  };

  const linkedNumber = (): string | undefined => {
    const phone = wa.ownJids().map((j) => phoneFromPnJid(j)).find((p) => !!p);
    return phone ? maskPhone(phone) : undefined;
  };

  const groupCheck = async (force = false): Promise<GroupCheck> => {
    const jid = settings.groupJid();
    const base: GroupCheck = { jid, name: settings.groupName(), source: settings.source() };
    if (!jid) return base;
    const { groups, error } = await loadGroups(force);
    if (error) return { ...base, lookupError: error };
    return { ...base, info: groups?.find((g) => g.jid === jid) };
  };

  app.get("/status", async (c) => {
    const now = repo.now();
    const today = localDate(now, config.TZ);
    const todays = fajrTime(today, config.LAT, config.LNG, config.FAJR_OFFSET_MINUTES);
    const tomorrows = fajrTime(nextDate(today), config.LAT, config.LNG, config.FAJR_OFFSET_MINUTES);
    const next = nextDailyRun(now, todays, tomorrows, repo.getMeta("last_daily_run"), today);
    const lastRunAt = repo.getMeta("last_daily_run_at");
    return c.html(
      statusPage(ctx(), {
        link: wa.linkStatus(),
        linkedNumber: linkedNumber(),
        group: await groupCheck(),
        outbox: {
          waiting: repo.countUnsent(MAX_SEND_ATTEMPTS),
          failed: repo.countFailed(MAX_SEND_ATTEMPTS),
          sentToday: sentTodayCount(repo, config.TZ),
          maxPerDay: config.MAX_MESSAGES_PER_DAY,
        },
        daily: {
          todaysFajr: formatLocal(todays.toISOString(), config.TZ),
          lastRun: lastRunAt ? formatLocal(lastRunAt, config.TZ) : undefined,
          nextRun: next === "due" ? "due" : formatLocal(next.toISOString(), config.TZ),
        },
      }),
    );
  });

  app.get("/whatsapp", async (c) => {
    const link = wa.linkStatus();
    // The SVG comes from the qrcode library (paths only), built from WhatsApp's QR text.
    // It is the one thing these pages insert unescaped, and it never contains applicant text.
    const qrSvg = link.state === "waiting_for_link" && link.qr ? await QRCode.toString(link.qr, { type: "svg", margin: 2 }) : undefined;
    const done = c.req.query("done");
    return c.html(whatsappPage(ctx(), { link, linkedNumber: linkedNumber(), qrSvg, notice: done ? DONE_MESSAGES[done] : undefined }));
  });

  app.get("/whatsapp/pair", (c) => c.html(pairFormPage(ctx())));

  app.post("/whatsapp/pair", async (c) => {
    const phone = normalizePhone(str((await c.req.parseBody()).phone, 30));
    if (!phone) return c.html(pairFormPage(ctx(), "That is not a valid phone number. Use digits with the country code, e.g. 97412345678."), 400);
    if (wa.linkStatus().state !== "waiting_for_link") {
      return c.html(pairFormPage(ctx(), "The bot is not waiting to be linked right now (it may be linked already, or still connecting). Check the WhatsApp page."), 409);
    }
    try {
      await wa.requestPairingCode(phone);
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "pairing code request failed");
      return c.html(pairFormPage(ctx(), "WhatsApp did not give a pairing code. Try again, or use the QR code."), 502);
    }
    return c.redirect("/whatsapp/pair/code", 303);
  });

  app.get("/whatsapp/pair/code", (c) => c.html(pairCodePage(ctx(), wa.linkStatus())));

  const isWhatsAppAction = (v: unknown): v is WhatsAppAction => v === "unlink" || v === "reconnect";

  app.get("/whatsapp/confirm", (c) => {
    const action = c.req.query("action");
    if (!isWhatsAppAction(action)) return c.html(errorPage(ctx(), "Unknown action", "That action does not exist.", { href: "/whatsapp", label: "Back" }), 400);
    return c.html(whatsappConfirmPage(ctx(), action, linkedNumber()));
  });

  app.post("/whatsapp/action", async (c) => {
    const action = (await c.req.parseBody()).action;
    if (!isWhatsAppAction(action)) return c.html(errorPage(ctx(), "Unknown action", "That action does not exist.", { href: "/whatsapp", label: "Back" }), 400);
    groupCache = undefined;
    if (action === "unlink") {
      await wa.unlink();
      repo.addEvent(null, "mo", "whatsapp_unlinked", "Unlinked WhatsApp from the dashboard and deleted the saved login");
    } else {
      await wa.reconnect();
      repo.addEvent(null, "mo", "whatsapp_reconnect", "Reconnected WhatsApp from the dashboard");
    }
    return c.redirect(`/whatsapp?done=${action}`, 303);
  });

  app.get("/settings", async (c) => {
    const force = c.req.query("refresh") === "1";
    const { groups, error } = await loadGroups(force);
    const done = c.req.query("done");
    return c.html(
      settingsPage(ctx(), { current: await groupCheck(), groups, groupsError: error, notice: done ? DONE_MESSAGES[done] : undefined }),
    );
  });

  /** Validate a settings change. Returns the chosen group or an error in plain words. */
  const checkSettings = async (groupJid: string, name: string): Promise<{ next: GroupInfo } | { error: string }> => {
    if (!name) return { error: "Enter the group name to use in messages." };
    const { groups, error } = await loadGroups();
    if (error) return { error };
    const next = groups?.find((g) => g.jid === groupJid);
    if (!next) return { error: "Choose one of the groups in the list." };
    return { next };
  };

  const settingsError = async (c: Context, error: string) => {
    const { groups, error: groupsError } = await loadGroups();
    return c.html(settingsPage(ctx(), { current: await groupCheck(), groups, groupsError, error }), 400);
  };

  app.get("/settings/confirm", async (c) => {
    const name = str(c.req.query("name"), 100);
    const checked = await checkSettings(str(c.req.query("group"), 100), name);
    if ("error" in checked) return settingsError(c, checked.error);
    const current = await groupCheck();
    const openInOldGroup = current.jid ? repo.listOpenApplications().filter((a) => a.groupJid === current.jid).length : 0;
    return c.html(settingsConfirmPage(ctx(), { current, next: checked.next, name, openInOldGroup }));
  });

  app.post("/settings", async (c) => {
    const body = await c.req.parseBody();
    const name = str(body.name, 100);
    const checked = await checkSettings(str(body.group, 100), name);
    if ("error" in checked) return settingsError(c, checked.error);
    settings.setGroup(checked.next.jid, name);
    repo.addEvent(null, "mo", "settings_changed", `Guarded group: ${checked.next.name} (${checked.next.jid}), name in messages: ${name}`);
    logger.info({ group: checked.next.jid }, "guarded group changed from the dashboard");
    return c.redirect("/settings?done=saved", 303);
  });

  return app;

  async function performAction(
    d: WebDeps,
    id: number,
    action: DashboardAction,
    actor: "mo" | "claude",
    note: string | null,
  ): Promise<{ ok: true } | { ok: false; error: string; status: 409 | 502 }> {
    const target = DASHBOARD_ACTIONS[action].to;
    if (action === "flag") {
      try {
        d.repo.transition(id, target, { actor, action: "flagged", detail: note, ...(note ? { fields: { note } } : {}) });
        return { ok: true };
      } catch (err) {
        if (err instanceof TransitionError) return { ok: false, error: `${err.message}. Nothing was changed.`, status: 409 };
        throw err;
      }
    }
    const decision = action === "approve" ? "approve" : "reject";
    const result = await bot.decide(id, decision, target, {
      actor,
      action: action === "approve" ? "approved" : action === "reject" ? "rejected" : "rejected_and_blacklisted",
      detail: note,
      note,
    });
    if (action === "reject_blacklist" && (result.ok || result.cancelled)) {
      const application = d.repo.getApplication(id);
      const reason = note ?? "Rejected and blacklisted from the dashboard";
      if (application?.phone && d.repo.addBlacklist("phone", application.phone, reason)) {
        d.repo.addEvent(id, actor, "blacklist_add", `phone ${application.phone}`);
      }
      if (application?.andrewId && d.repo.addBlacklist("andrew_id", application.andrewId, reason)) {
        d.repo.addEvent(id, actor, "blacklist_add", `andrew_id ${application.andrewId}`);
      }
    }
    if (result.ok) return { ok: true };
    return { ok: false, error: result.error, status: result.cancelled ? 409 : 502 };
  }
}

export function startServer(app: Hono, host: string, port: number, logger: Logger): ServerType {
  return serve({ fetch: app.fetch, hostname: host, port }, (info) => {
    logger.info(`Dashboard listening on http://${info.address}:${info.port}`);
  });
}
