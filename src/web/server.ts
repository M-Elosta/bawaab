// The dashboard: routes, CSRF check, security headers.
import { serve, type ServerType } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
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
import {
  availableActions,
  DASHBOARD_ACTIONS,
  isDashboardAction,
  isState,
  roleMay,
  type DashboardAction,
  type Permissions,
  type Role,
  type State,
} from "../core/states.ts";
import { addDays, localYear } from "../core/time.ts";
import { normalizeEditedAnswer, primaryValues, validateFormFields } from "../core/form.ts";
import { validateTiming } from "../core/timing.ts";
import { parseStoredTexts, validateTexts } from "../core/texts.ts";
import { hashToken, LoginLimiter, newSessionToken, roleForPassword, safeNext, SESSION_COOKIE, SESSION_DAYS } from "./auth.ts";
import { TransitionError, type Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import {
  groupSettingsPage,
  pairCodePage,
  pairFormPage,
  settingsPage,
  statusPage,
  whatsappConfirmPage,
  whatsappPage,
  type GroupHealth,
  type GroupRow,
  type WhatsAppAction,
} from "./views-admin.ts";
import {
  applicationPage,
  blacklistConfirmRemovePage,
  blacklistPage,
  confirmPage,
  errorPage,
  homePage,
  loginPage,
  type PageContext,
} from "./views.ts";

export interface WebDeps {
  repo: Repo;
  bot: Bot;
  wa: WhatsApp;
  settings: Settings;
  config: Pick<
    Config,
    "TZ" | "DIRECTORY_LOOKUP_URL" | "LAT" | "LNG" | "FAJR_OFFSET_MINUTES" | "MAX_MESSAGES_PER_DAY" | "USER_PASSWORD_HASH" | "AGENT_PASSWORD_HASH"
  >;
  logger: Logger;
  /** Wrong-password slowdown. Tests pass their own. */
  limiter?: LoginLimiter;
  /** Set the cookie's Secure flag (default true). */
  secureCookies?: boolean;
}

export type Env = { Variables: { role: Role } };

const MAX_NOTE = 1000;

const DONE_MESSAGES: Record<string, string> = {
  approve: "Approved. They are being added to the group.",
  reject: "Rejected.",
  reject_blacklist: "Rejected and blacklisted.",
  needs_human: "Marked as needing a human.",
  note: "Note saved.",
  fields: "Fields saved.",
  timing: "Timing saved.",
  texts: "Messages saved.",
  form: "Form fields saved.",
  added: "Added to the blacklist.",
  saved: "Settings saved.",
  unlink: "Unlinked. Scan the new QR code to link a phone.",
  reconnect: "Reconnecting...",
  removed: "Removed from the blacklist.",
};

/**
 * CSRF protection. Any website open in the reviewer's browser could try to POST
 * here. Browsers say where a request came from: only accept POSTs from our own pages.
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


export function directoryUrl(template: string | undefined, andrewId: string | null): string | undefined {
  if (!template || !andrewId) return undefined;
  return template.replaceAll("{ANDREW_ID}", encodeURIComponent(andrewId));
}

export function createApp(deps: WebDeps): Hono<Env> {
  const { repo, bot, wa, settings, config, logger } = deps;
  const limiter = deps.limiter ?? new LoginLimiter();
  const app = new Hono<Env>();
  const ctx = (c: Context<Env>): PageContext => {
    const role = c.get("role");
    if (!role) return { tz: config.TZ };
    const counts = repo.countByState();
    return { tz: config.TZ, role, linkState: wa.linkStatus().state, waiting: counts.NEEDS_REVIEW + counts.NEEDS_HUMAN };
  };
  const perms = (): Permissions => ({ agentMayReject: repo.getMeta("agent_may_reject") === "1" });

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

  // ── Login ──────────────────────────────────────────────────────────────────

  // Every page except /login needs a session. The role comes from the session.
  app.use("*", async (c, next) => {
    if (c.req.path === "/login") return next();
    const token = getCookie(c, SESSION_COOKIE);
    const role = token ? repo.findSession(hashToken(token)) : undefined;
    if (!role) {
      const url = new URL(c.req.url);
      return c.redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, 303);
    }
    c.set("role", role);
    return next();
  });

  // Pages only the user may use. The AI agent gets a plain refusal.
  const userOnly = async (c: Context<Env>, next: () => Promise<void>) => {
    if (c.get("role") !== "user") {
      return c.html(errorPage(ctx(c), "For the user only", "This page or action is only for the user, not the AI agent.", { href: "/", label: "Back to applications" }), 403);
    }
    return next();
  };
  for (const path of ["/whatsapp", "/whatsapp/*", "/settings", "/settings/*"]) app.use(path, userOnly);

  app.get("/login", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    const next = safeNext(c.req.query("next"));
    if (token && repo.findSession(hashToken(token))) return c.redirect(next, 303);
    return c.html(loginPage(ctx(c), { next }));
  });

  app.post("/login", async (c) => {
    const body = await c.req.parseBody();
    const next = safeNext(str(body.next, 500));
    const wait = limiter.waitMs();
    if (wait > 0) {
      return c.html(loginPage(ctx(c), { next, error: `Too many wrong passwords. Wait ${Math.ceil(wait / 1000)} seconds and try again.` }), 429);
    }
    const role = roleForPassword(typeof body.password === "string" ? body.password.slice(0, 500) : "", {
      user: config.USER_PASSWORD_HASH,
      agent: config.AGENT_PASSWORD_HASH,
    });
    if (!role) {
      limiter.fail();
      logger.warn("wrong dashboard password");
      return c.html(loginPage(ctx(c), { next, error: "Wrong password." }), 401);
    }
    limiter.succeed();
    repo.deleteExpiredSessions();
    const token = newSessionToken();
    repo.createSession(hashToken(token), role, addDays(repo.now(), SESSION_DAYS).toISOString());
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: deps.secureCookies ?? true,
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_DAYS * 24 * 3600,
    });
    logger.info({ role }, "signed in to the dashboard");
    return c.redirect(next, 303);
  });

  app.post("/logout", (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) repo.deleteSession(hashToken(token));
    deleteCookie(c, SESSION_COOKIE, { path: "/", secure: deps.secureCookies ?? true });
    return c.redirect("/login", 303);
  });

  app.onError((err, c) => {
    logger.error({ err, path: c.req.path }, "dashboard error");
    return c.html(errorPage(ctx(c), "Something went wrong", "The server hit an unexpected error. Details are in the logs."), 500);
  });

  app.notFound((c) => c.html(errorPage(ctx(c), "Not found", "There is no page here.", { href: "/", label: "Go to the applications list" }), 404));

  // ── Applications ───────────────────────────────────────────────────────────

  app.get("/", (c) => {
    const tabParam = c.req.query("tab") ?? "NEEDS_REVIEW";
    const tab: State | "ALL" = tabParam === "ALL" ? "ALL" : isState(tabParam) ? tabParam : "NEEDS_REVIEW";
    const groups = settings.groups.list();
    const groupParam = c.req.query("group");
    const group = groups.find((g) => g.jid === groupParam)?.jid;
    const state = tab === "ALL" ? undefined : tab;
    return c.html(
      homePage(ctx(c), {
        tab,
        group,
        groups: groups.map((g) => ({ jid: g.jid, name: g.name })),
        counts: repo.countByState(),
        applications: group ? repo.listApplicationsInGroup(group, state) : repo.listApplications(state),
      }),
    );
  });

  const showApplication = (c: Context<Env>, id: number, extra: { notice?: string; error?: string } = {}, status: 200 | 400 | 409 | 502 = 200) => {
    const application = repo.getApplication(id);
    if (!application) return c.html(errorPage(ctx(c), "Not found", `There is no Applicant #${id}.`, { href: "/", label: "Back to applications" }), 404);
    return c.html(
      applicationPage(ctx(c), {
        app: application,
        events: repo.listEvents(id),
        messages: repo.listMessages(id),
        fields: settings.groups.formFor(application.groupJid),
        edits: repo.listFieldEdits(id),
        actions: availableActions(application.state, c.get("role"), perms()),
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
    const back = { href: `/applications/${id}`, label: `Back to Applicant #${id}` };
    const action = c.req.query("action");
    const role = c.get("role");
    const note = str(c.req.query("note"), MAX_NOTE);
    if (!isDashboardAction(action)) return c.html(errorPage(ctx(c), "Unknown action", "That action does not exist.", back), 400);
    const problem = checkAction(role, application.state, action, note);
    if (problem) return c.html(errorPage(ctx(c), "Not possible", problem.text, back), problem.status);
    return c.html(confirmPage(ctx(c), { app: application, action, note }));
  });

  app.post("/applications/:id/action", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === undefined) return c.notFound();
    const application = repo.getApplication(id);
    if (!application) return c.notFound();
    const body = await c.req.parseBody();
    const action = body.action;
    const role = c.get("role");
    const note = str(body.note, MAX_NOTE) || null;
    if (!isDashboardAction(action)) return showApplication(c, id, { error: "Unknown action. Nothing was changed." }, 400);
    const problem = checkAction(role, application.state, action, note ?? "");
    if (problem) return c.html(errorPage(ctx(c), "Not possible", `${problem.text} Nothing was changed.`, { href: `/applications/${id}`, label: `Back to Applicant #${id}` }), problem.status);

    const result = await performAction(deps, id, action, role, note);
    if (result.ok) return c.redirect(`/applications/${id}?done=${action}`, 303);
    return showApplication(c, id, { error: result.error }, result.status);
  });

  /** Why this role can't do this action now, or undefined if it can. The server always checks. */
  const checkAction = (role: Role, state: State, action: DashboardAction, note: string): { text: string; status: 400 | 403 | 409 } | undefined => {
    if (!roleMay(role, action, perms())) return { text: "Your login is not allowed to do this.", status: 403 };
    if (!(DASHBOARD_ACTIONS[action].from as readonly State[]).includes(state)) {
      return { text: `This application is ${state}; that action is not available.`, status: 409 };
    }
    if (role === "agent" && !note) return { text: "Write a note saying what you checked (for \"Needs a human\", the reason).", status: 400 };
    if (action === "needs_human" && !note) return { text: "Write the reason it needs a human.", status: 400 };
    return undefined;
  };

  // Edit the fields read from their messages (user and AI agent). Their messages stay as they are.
  app.post("/applications/:id/fields", async (c) => {
    const id = parseId(c.req.param("id"));
    const application = id === undefined ? undefined : repo.getApplication(id);
    if (id === undefined || !application) return c.notFound();
    const body = await c.req.parseBody();
    const role = c.get("role");
    const fieldsList = settings.groups.formFor(application.groupJid);
    const year = localYear(repo.now(), config.TZ);
    const answers = { ...application.answers };
    const sources = { ...application.answerSources };
    const changed: string[] = [];
    for (const f of fieldsList) {
      const raw = str(body[`f_${f.id}`], 200);
      const next = raw === "" ? undefined : normalizeEditedAnswer(f.type, raw, year);
      if (raw !== "" && next === undefined) {
        return showApplication(c, id, { error: `"${f.label}" doesn't look right${f.type === "andrew_id" ? " (an Andrew ID is letters and digits, starting with a letter)" : f.type === "year" ? " (use a 4-digit year)" : ""}. Nothing was saved.` }, 400);
      }
      const old = answers[f.id];
      if (String(old ?? "") === String(next ?? "")) continue;
      if (next === undefined) delete answers[f.id];
      else answers[f.id] = next;
      sources[f.id] = { from: "edit", actor: role, at: repo.now().toISOString() };
      repo.addFieldEdit({ applicationId: id, fieldId: f.id, fieldLabel: f.label, oldValue: old === undefined ? null : String(old), newValue: next === undefined ? null : String(next), actor: role });
      changed.push(f.label);
    }
    if (changed.length === 0) return c.redirect(`/applications/${id}`, 303);
    const p = primaryValues(answers, fieldsList);
    repo.updateApplication(id, { answers, answerSources: sources, name: p.name, andrewId: p.andrewId, gradYear: p.gradYear });
    // The history names the fields, never their values (typed by the applicant).
    repo.addEvent(id, role, "fields_edited", `Edited: ${changed.join(", ")}`);
    return c.redirect(`/applications/${id}?done=fields`, 303);
  });

  app.post("/applications/:id/note", async (c) => {
    const id = parseId(c.req.param("id"));
    if (id === undefined || !repo.getApplication(id)) return c.notFound();
    const note = str((await c.req.parseBody()).note, MAX_NOTE);
    if (!note) return showApplication(c, id, { error: "The note is empty. Nothing was saved." }, 400);
    repo.updateApplication(id, { note });
    repo.addEvent(id, c.get("role"), "note", note);
    return c.redirect(`/applications/${id}?done=note`, 303);
  });

  // ── Blacklist ──────────────────────────────────────────────────────────────

  const blacklistGroups = () => settings.groups.list().map((g) => ({ jid: g.jid, name: g.name }));

  app.get("/blacklist", (c) => {
    const done = c.req.query("done");
    return c.html(blacklistPage(ctx(c), { entries: repo.listBlacklist(), groups: blacklistGroups(), notice: done ? DONE_MESSAGES[done] : undefined }));
  });

  app.post("/blacklist", userOnly, async (c) => {
    const body = await c.req.parseBody();
    const kind = body.kind;
    const reason = str(body.reason, 300) || null;
    const groupJid = str(body.group, 100) || null;
    if (groupJid && !settings.groups.get(groupJid)) return c.html(blacklistPage(ctx(c), { entries: repo.listBlacklist(), groups: blacklistGroups(), error: "Choose a group from the list." }), 400);
    const fail = (error: string) => c.html(blacklistPage(ctx(c), { entries: repo.listBlacklist(), groups: blacklistGroups(), error }), 400);
    if (!isBlacklistKind(kind)) return fail("Choose a kind: phone number or Andrew ID.");
    const value = normalizeBlacklistValue(kind, str(body.value, 100));
    if (!value) {
      return fail(kind === "phone" ? "That is not a valid phone number. Use digits with the country code, e.g. 97412345678." : "That is not a valid Andrew ID.");
    }
    if (!repo.addBlacklist(kind, value, reason, groupJid)) return fail(`${value} is already on the blacklist.`);
    repo.addEvent(null, "user", "blacklist_add", `${kind} ${value}${reason ? `: ${reason}` : ""}`);
    return c.redirect("/blacklist?done=added", 303);
  });

  app.get("/blacklist/:id/confirm-remove", userOnly, (c) => {
    const id = parseId(c.req.param("id"));
    const entry = id === undefined ? undefined : repo.getBlacklistEntry(id);
    if (!entry) return c.notFound();
    return c.html(blacklistConfirmRemovePage(ctx(c), entry));
  });

  app.post("/blacklist/:id/remove", userOnly, (c) => {
    const id = parseId(c.req.param("id"));
    const entry = id === undefined ? undefined : repo.getBlacklistEntry(id);
    if (!entry) return c.notFound();
    repo.removeBlacklist(entry.id);
    repo.addEvent(null, "user", "blacklist_remove", `${entry.kind} ${entry.value}`);
    return c.redirect("/blacklist?done=removed", 303);
  });


  // ── Status (everyone), WhatsApp link and settings (user only) ──────────────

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

  /** Health of every enabled group: is the bot in it, admin, approval on, how many waiting. */
  const groupHealth = async (force = false): Promise<GroupHealth[]> => {
    const { groups, error } = await loadGroups(force);
    const waiting = repo.waitingByGroup();
    return settings.groups.enabled().map((g) => ({
      jid: g.jid,
      name: g.name,
      info: groups?.find((x) => x.jid === g.jid),
      lookupError: error,
      waiting: waiting[g.jid] ?? 0,
    }));
  };

  app.get("/status", async (c) => {
    const now = repo.now();
    const today = localDate(now, config.TZ);
    const todays = fajrTime(today, config.LAT, config.LNG, config.FAJR_OFFSET_MINUTES);
    const tomorrows = fajrTime(nextDate(today), config.LAT, config.LNG, config.FAJR_OFFSET_MINUTES);
    const next = nextDailyRun(now, todays, tomorrows, repo.getMeta("last_daily_run"), today);
    const lastRunAt = repo.getMeta("last_daily_run_at");
    return c.html(
      statusPage(ctx(c), {
        link: wa.linkStatus(),
        linkedNumber: linkedNumber(),
        groups: await groupHealth(),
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
    return c.html(whatsappPage(ctx(c), { link, linkedNumber: linkedNumber(), qrSvg, notice: done ? DONE_MESSAGES[done] : undefined }));
  });

  app.get("/whatsapp/pair", (c) => c.html(pairFormPage(ctx(c))));

  app.post("/whatsapp/pair", async (c) => {
    const phone = normalizePhone(str((await c.req.parseBody()).phone, 30));
    if (!phone) return c.html(pairFormPage(ctx(c), "That is not a valid phone number. Use digits with the country code, e.g. 97412345678."), 400);
    if (wa.linkStatus().state !== "waiting_for_link") {
      return c.html(pairFormPage(ctx(c), "The bot is not waiting to be linked right now (it may be linked already, or still connecting). Check the WhatsApp page."), 409);
    }
    try {
      await wa.requestPairingCode(phone);
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "pairing code request failed");
      return c.html(pairFormPage(ctx(c), "WhatsApp did not give a pairing code. Try again, or use the QR code."), 502);
    }
    return c.redirect("/whatsapp/pair/code", 303);
  });

  app.get("/whatsapp/pair/code", (c) => c.html(pairCodePage(ctx(c), wa.linkStatus())));

  const isWhatsAppAction = (v: unknown): v is WhatsAppAction => v === "unlink" || v === "reconnect";

  app.get("/whatsapp/confirm", (c) => {
    const action = c.req.query("action");
    if (!isWhatsAppAction(action)) return c.html(errorPage(ctx(c), "Unknown action", "That action does not exist.", { href: "/whatsapp", label: "Back" }), 400);
    return c.html(whatsappConfirmPage(ctx(c), action, linkedNumber()));
  });

  app.post("/whatsapp/action", async (c) => {
    const action = (await c.req.parseBody()).action;
    if (!isWhatsAppAction(action)) return c.html(errorPage(ctx(c), "Unknown action", "That action does not exist.", { href: "/whatsapp", label: "Back" }), 400);
    groupCache = undefined;
    if (action === "unlink") {
      await wa.unlink();
      repo.addEvent(null, "user", "whatsapp_unlinked", "Unlinked WhatsApp from the dashboard and deleted the saved login");
    } else {
      await wa.reconnect();
      repo.addEvent(null, "user", "whatsapp_reconnect", "Reconnected WhatsApp from the dashboard");
    }
    return c.redirect(`/whatsapp?done=${action}`, 303);
  });

  /** Every group the bot is in (from WhatsApp), plus groups set up before that it has left. */
  const settingsRows = async (force = false): Promise<{ rows: GroupRow[]; error?: string }> => {
    const { groups, error } = await loadGroups(force);
    const configured = settings.groups.list();
    const rows: GroupRow[] = (groups ?? []).map((g) => {
      const conf = configured.find((x) => x.jid === g.jid);
      return { jid: g.jid, whatsappName: g.name, info: g, enabled: !!conf?.enabled, name: conf?.name };
    });
    for (const conf of configured) if (!rows.some((r) => r.jid === conf.jid)) rows.push({ jid: conf.jid, whatsappName: undefined, enabled: conf.enabled, name: conf.name });
    return { rows, ...(error ? { error } : {}) };
  };

  const showSettings = async (c: Context<Env>, extra: { notice?: string; error?: string } = {}, status: 200 | 400 = 200, force = false) => {
    const { rows, error } = await settingsRows(force);
    return c.html(
      settingsPage(ctx(c), {
        rows,
        groupsError: error,
        agentMayReject: perms().agentMayReject,
        timing: settings.timing(),
        ...extra,
      }),
      status,
    );
  };

  app.get("/settings", async (c) => {
    const done = c.req.query("done");
    return showSettings(c, done && DONE_MESSAGES[done] ? { notice: DONE_MESSAGES[done] } : {}, 200, c.req.query("refresh") === "1");
  });

  // Switch screening on or off for one group. Easy to undo, so no confirm page.
  app.post("/settings/groups/toggle", async (c) => {
    const body = await c.req.parseBody();
    const jid = str(body.jid, 100);
    const on = body.enable === "1";
    const { rows } = await settingsRows();
    const row = rows.find((r) => r.jid === jid);
    if (!row) return showSettings(c, { error: "That group is not in the list." }, 400);
    settings.groups.save(jid, { enabled: on, ...(row.name ? {} : { name: row.whatsappName ?? "our group" }) });
    const open = repo.listOpenApplications().filter((a) => a.groupJid === jid).length;
    repo.addEvent(null, "user", "settings_changed", `Screening ${on ? "on" : "off"} for ${row.whatsappName ?? jid}`);
    logger.info({ group: jid, enabled: on }, "group screening changed");
    const notice = on
      ? `Screening is on for ${row.whatsappName ?? row.name ?? jid}.`
      : `Screening is off for ${row.whatsappName ?? row.name ?? jid}. Its join requests are now ignored.${open ? ` ${open} open application(s) stay; you can still decide them.` : ""}`;
    return showSettings(c, { notice });
  });

  const groupForEditing = async (jid: string) => {
    const { rows } = await settingsRows();
    const row = rows.find((r) => r.jid === jid);
    if (!row) return undefined;
    const conf = settings.groups.get(jid) ?? { jid, enabled: false, name: row.whatsappName ?? "our group", form: settings.groups.formFor(jid), texts: parseStoredTexts(null) };
    return { row, conf };
  };

  app.get("/settings/groups/:jid", async (c) => {
    const found = await groupForEditing(c.req.param("jid"));
    if (!found) return c.notFound();
    const done = c.req.query("done");
    return c.html(groupSettingsPage(ctx(c), { ...found, notice: done ? DONE_MESSAGES[done] : undefined }));
  });

  app.post("/settings/groups/:jid", async (c) => {
    const jid = c.req.param("jid");
    const found = await groupForEditing(jid);
    if (!found) return c.notFound();
    const b = await c.req.parseBody();
    const t = (k: string) => str(b[k], 4000);
    const name = str(b.name, 100);
    if (!name) return c.html(groupSettingsPage(ctx(c), { ...found, error: "Enter the group name used in messages." }), 400);
    const result = validateTexts({
      intro: t("intro"),
      reminder: t("reminder"),
      received: t("received"),
      alsoReceived: t("alsoReceived"),
      approved: { on: b.approved_on === "1", text: t("approved") },
      rejected: { on: b.rejected_on === "1", text: t("rejected") },
      expired: { on: b.expired_on === "1", text: t("expired") },
    });
    if (!result.ok) return c.html(groupSettingsPage(ctx(c), { ...found, error: `Not saved. ${result.error}` }), 400);
    settings.groups.save(jid, { name, texts: result.texts, ...(settings.groups.get(jid) ? {} : { form: found.conf.form }) });
    repo.addEvent(null, "user", "settings_changed", `Messages changed for ${found.row.whatsappName ?? jid}`);
    return c.redirect(`/settings/groups/${encodeURIComponent(jid)}?done=texts`, 303);
  });

  app.post("/settings/groups/:jid/form", async (c) => {
    const jid = c.req.param("jid");
    const found = await groupForEditing(jid);
    if (!found) return c.notFound();
    const body = await c.req.parseBody();
    const count = Math.min(Number(body.count) || 0, 20);
    const rows = [];
    for (let i = 0; i < count; i++) rows.push({ id: str(body[`id_${i}`], 40) || undefined, label: str(body[`label_${i}`], 200), type: str(body[`type_${i}`], 20) });
    const result = validateFormFields(rows);
    if (!result.ok) return c.html(groupSettingsPage(ctx(c), { ...found, error: `Form fields not saved. ${result.error}` }), 400);
    settings.groups.save(jid, { form: result.fields, ...(settings.groups.get(jid) ? {} : { name: found.conf.name }) });
    repo.addEvent(null, "user", "settings_changed", `Form fields for ${found.row.whatsappName ?? jid}: ${result.fields.map((f) => f.label).join(", ")}`);
    return c.redirect(`/settings/groups/${encodeURIComponent(jid)}?done=form`, 303);
  });

  app.post("/settings/timing", async (c) => {
    const body = await c.req.parseBody();
    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) if (typeof v === "string") flat[k] = v;
    const result = validateTiming(flat);
    if (!result.ok) return showSettings(c, { error: `Timing not saved. ${result.errors.join(" ")}` }, 400);
    settings.setTiming(result.timing);
    repo.addEvent(null, "user", "settings_changed", "Timing changed");
    return c.redirect("/settings?done=timing", 303);
  });

  app.post("/settings/agent", async (c) => {
    const on = (await c.req.parseBody()).agent_may_reject === "1";
    repo.setMeta("agent_may_reject", on ? "1" : "0");
    repo.addEvent(null, "user", "settings_changed", `AI agent may reject: ${on ? "yes" : "no"}`);
    return c.redirect("/settings?done=saved", 303);
  });

  return app;

  async function performAction(
    d: WebDeps,
    id: number,
    action: DashboardAction,
    actor: Role,
    note: string | null,
  ): Promise<{ ok: true } | { ok: false; error: string; status: 409 | 502 }> {
    const target = DASHBOARD_ACTIONS[action].to;
    if (action === "needs_human") {
      try {
        d.repo.transition(id, target, { actor, action: "needs_human", detail: note, fields: { note, humanReason: note } });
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
      // The group's approved / rejected message, if it's switched on. Never after a blacklisting.
      message: action === "approve" ? (bot.decisionMessage(d.repo.getApplication(id)!, "approved") ?? null) : action === "reject" ? (bot.decisionMessage(d.repo.getApplication(id)!, "rejected") ?? null) : null,
    });
    if (action === "reject_blacklist" && (result.ok || result.cancelled)) {
      const application = d.repo.getApplication(id);
      const reason = note ?? "Rejected and blacklisted from the dashboard";
      if (application?.phone && d.repo.addBlacklist("phone", application.phone, reason)) {
        d.repo.addEvent(id, actor, "blacklist_add", `phone ${application.phone}`);
      }
      if (application?.andrewId && d.repo.addBlacklist("andrew_id", application.andrewId, reason)) {
        d.repo.addEvent(id, actor, "blacklist_add", "Their Andrew ID was added to the blacklist");
      }
    }
    if (result.ok) return { ok: true };
    return { ok: false, error: result.error, status: result.cancelled ? 409 : 502 };
  }
}

export function startServer(app: Hono<Env>, host: string, port: number, logger: Logger): ServerType {
  return serve({ fetch: app.fetch, hostname: host, port }, (info) => {
    logger.info(`Dashboard listening on http://${info.address}:${info.port}`);
  });
}
