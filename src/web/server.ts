// The dashboard: routes, CSRF check, security headers.
import { serve, type ServerType } from "@hono/node-server";
import { Hono, type Context } from "hono";
import type { Bot } from "../bot/handlers.ts";
import type { WhatsApp } from "../bot/whatsapp.ts";
import type { Config } from "../config.ts";
import { isBlacklistKind, normalizeBlacklistValue } from "../core/blacklist.ts";
import { availableActions, DASHBOARD_ACTIONS, isDashboardAction, isState, type DashboardAction, type State } from "../core/states.ts";
import { TransitionError, type Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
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
  config: Pick<Config, "TZ" | "DIRECTORY_LOOKUP_URL">;
  logger: Logger;
}

const MAX_NOTE = 1000;

const DONE_MESSAGES: Record<string, string> = {
  approve: "Approved. They are being added to the group.",
  reject: "Rejected.",
  reject_blacklist: "Rejected and blacklisted.",
  flag: "Flagged for Mo.",
  added: "Added to the blacklist.",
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
  const { repo, bot, wa, config, logger } = deps;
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
