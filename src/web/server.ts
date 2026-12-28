// The dashboard: routes, CSRF check, security headers.
import { serve, type ServerType } from "@hono/node-server";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { Bot } from "../bot/handlers.ts";
import QRCode from "qrcode";
import { latest, MAX_SEND_ATTEMPTS, NEXT_COLD_KEY, NEXT_WARM_KEY, nextDueAt, sentTodayCount } from "../bot/outbox.ts";
import { projectSends, quietHoursEnd } from "../core/sending.ts";
import { kindLabel } from "../core/history.ts";
import { phoneFromPnJid, type GroupInfo, type WhatsApp } from "../bot/whatsapp.ts";
import { maskPhone, type Config } from "../config.ts";
import { normalizePhone } from "../core/blacklist.ts";
import { formatClock, formatLocal, localDate, nextDate } from "../core/time.ts";
import { howItEnded, timeLeftText } from "../core/outcome.ts";
import { historyLines } from "../core/history.ts";
import { fajrTime, nextDailyRun } from "../scheduler/fajr.ts";
import type { Settings } from "../settings.ts";
import type { Protection } from "../protection.ts";
import { isBlacklistKind, normalizeBlacklistValue } from "../core/blacklist.ts";
import {
  availableActions,
  mayActOn,
  DASHBOARD_ACTIONS,
  isDashboardAction,
  isOpen,
  roleMay,
  type DashboardAction,
  type Permissions,
  type Role,
  type State,
} from "../core/states.ts";
import { addDays, localYear } from "../core/time.ts";
import { toCsv } from "../core/csv.ts";
import {
  BLACKLIST_CSV_HEADER,
  BLACKLIST_FORMAT,
  parseImportFile,
  SETTINGS_FORMAT,
  SETTINGS_VERSION,
  type ImportedBlacklistEntry,
  type ImportedSettings,
} from "../core/importing.ts";
import { decisionsWarningPage, exportPage, importPreviewPage } from "./views-data.ts";
import { summaryPage } from "./views-summary.ts";
import { isPeriod, periodStart, summarize, type Period } from "../core/summary.ts";
import { nearBlacklist, reviewWarnings } from "../core/checks.ts";
import { randomBytes } from "node:crypto";
import { WIPED } from "../db/queries.ts";
import { normalizeEditedAnswer, primaryValues, validateFormFields } from "../core/form.ts";
import { advancedTimingChanged, validateTiming } from "../core/timing.ts";
import { formatDeadline, joinText, parseOpeners, parseStoredTexts, validateTexts } from "../core/texts.ts";
import { cannotSwitchOn, filterGroups, groupLabels } from "../core/grouplist.ts";
import { isStaticPath, STATIC_FILES } from "./static.ts";
import { AGENT_COOKIE, AGENT_COOKIE_DAYS, isAllowedHost, roleFromCookie } from "./auth.ts";
import { TransitionError, type Repo } from "../db/queries.ts";
import type { Logger } from "../logger.ts";
import {
  agentPage,
  alertsPage,
  groupSettingsPage,
  groupsSettingsPage,
  pairCodePage,
  pairFormPage,
  statusPage,
  timingPage,
  whatsappConfirmPage,
  whatsappPage,
  type GroupHealth,
  type GroupListRow,
  type GroupRow,
  type WhatsAppAction,
} from "./views-admin.ts";
import {
  applicationPage,
  bulkConfirmPage,
  bulkResultPage,
  DONE_STATES,
  isTab,
  messageConfirmPage,
  newMarkerCode,
  TABS,
  type Tab,
  blacklistConfirmRemovePage,
  blacklistPage,
  confirmPage,
  errorPage,
  homePage,
  agentModeCheckPage,
  agentModePage,
  type PageContext,
} from "./views.ts";

export interface WebDeps {
  repo: Repo;
  bot: Bot;
  /** Anti-ban protections: ban-risk score, pause and resume. */
  protection?: Protection | undefined;
  wa: WhatsApp;
  settings: Settings;
  config: Pick<Config, "TZ" | "LAT" | "LNG" | "FAJR_OFFSET_MINUTES" | "MAX_MESSAGES_PER_DAY" | "DASHBOARD_URL">;
  logger: Logger;
  /** Set the AI agent cookie's Secure flag (default true). */
  secureCookies?: boolean;
}

export type Env = { Variables: { role: Role } };

const MAX_NOTE = 1000;

const DONE_MESSAGES: Record<string, string> = {
  needs_human: "Marked as needing a human.",
  queued: "Decided. It goes to WhatsApp after a random wait (never instant, never in the quiet hours), then within WhatsApp's limit of 3 per 10 minutes. It will be done automatically; the time is shown below.",
  note: "Note saved.",
  fields: "Fields saved.",
  message: "Message queued. It will be sent after the usual random gap.",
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


export function createApp(deps: WebDeps): Hono<Env> {
  const { repo, bot, wa, settings, config, logger } = deps;
  const app = new Hono<Env>();
  const ctx = (c: Context<Env>): PageContext => {
    const role = c.get("role");
    if (!role) return { tz: config.TZ, path: c.req.path };
    const counts = repo.countByState();
    const pause = deps.protection?.pauseLabel();
    // The AI agent has no Start sending button: tell it who it waits for.
    const halted = [role === "agent" && pause === "Press Start sending" ? "Waiting for the user" : pause, settings.receivingOff() ? "Replies off" : undefined].filter((x): x is string => !!x);
    const hold = deps.protection?.allBlockedUntil();
    const holdUntil = hold && hold > repo.now() ? hold.toISOString() : undefined;
    return { tz: config.TZ, path: c.req.path, role, linkState: wa.linkStatus().state, halted, holdUntil, waiting: counts.NEEDS_REVIEW + counts.NEEDS_HUMAN };
  };
  const perms = (): Permissions => ({ agentMayReject: repo.getMeta("agent_may_reject") === "1" });

  // DNS rebinding: only answer to the names the dashboard is really reached by.
  app.use("*", async (c, next) => {
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    if (!isAllowedHost(host, config.DASHBOARD_URL)) {
      logger.warn({ host: host.slice(0, 100) }, "refused a request for an unknown host name");
      return c.text("Forbidden: open the dashboard at its own address.", 403);
    }
    await next();
  });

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
    // Still no scripts at all. Images and the manifest only from this site (the logo, for the phone app).
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "no-referrer");
    // Pages hold personal data: never cached. The logo and manifest may be (they hold nothing private).
    c.header("Cache-Control", isStaticPath(c.req.path) && c.res.status === 200 ? "public, max-age=86400" : "no-store");
  });

  // ── Phone app: manifest and logo (no sign-in needed, nothing private) ──────

  for (const [path, file] of STATIC_FILES) {
    app.get(path, (c) => c.body(file.body, 200, { "Content-Type": file.type }));
  }

  // ── Who is using it ────────────────────────────────────────────────────────

  // No sign-in: anyone who can reach the dashboard (the server itself, Tailscale) is the user.
  // A browser switched to the AI agent view on /agent-mode gets the agent's limited rights.
  app.use("*", async (c, next) => {
    c.set("role", roleFromCookie(getCookie(c, AGENT_COOKIE)));
    return next();
  });

  // Pages only the user may use. The AI agent gets a plain refusal.
  const userOnly = async (c: Context<Env>, next: () => Promise<void>) => {
    if (c.get("role") !== "user") {
      return c.html(errorPage(ctx(c), "For the user only", "This page or action is only for the user, not the AI agent.", { href: "/", label: "Back to applications" }), 403);
    }
    return next();
  };
  for (const path of ["/whatsapp", "/whatsapp/*", "/settings", "/settings/*", "/export", "/export/*", "/import", "/import/*", "/agent-mode"]) app.use(path, userOnly);

  // Old bookmarks and home-screen apps from when there was a sign-in page.
  app.get("/login", (c) => c.redirect("/", 303));

  // Switch this browser to the AI agent view (once, in the agent's own browser profile).
  app.get("/agent-mode", (c) => c.html(agentModePage(ctx(c))));
  app.post("/agent-mode", (c) => {
    setCookie(c, AGENT_COOKIE, "1", {
      httpOnly: true,
      // Secure only over HTTPS (a browser drops a Secure cookie on plain http, which would leave it with full rights).
      secure: deps.secureCookies ?? new URL(config.DASHBOARD_URL).protocol === "https:",
      // Lax, not Strict: Strict leaves the cookie out when the agent follows a link from another site,
      // and without it that page would open with full rights. This cookie only takes rights away.
      sameSite: "Lax",
      path: "/",
      maxAge: AGENT_COOKIE_DAYS * 24 * 3600,
    });
    return c.redirect("/agent-mode/check", 303);
  });
  // Did the browser keep the cookie? Only then is it really in the AI agent view.
  app.get("/agent-mode/check", (c) => {
    const ok = c.get("role") === "agent";
    if (ok) {
      repo.addEvent(null, "user", "agent_mode_on", "A browser was switched to the AI agent view");
      logger.info("a browser was switched to the AI agent view");
    }
    return c.html(agentModeCheckPage(ctx(c), ok), ok ? 200 : 409);
  });

  app.onError((err, c) => {
    logger.error({ err, path: c.req.path }, "dashboard error");
    return c.html(errorPage(ctx(c), "Something went wrong", "The server hit an unexpected error. Details are in the logs."), 500);
  });

  app.notFound((c) => c.html(errorPage(ctx(c), "Not found", "There is no page here.", { href: "/", label: "Go to the applications list" }), 404));

  // ── Applications ───────────────────────────────────────────────────────────

  app.get("/", (c) => {
    const tab: Tab = isTab(c.req.query("tab")) ? (c.req.query("tab") as Tab) : "review";
    const groups = settings.groups.list();
    const group = groups.find((g) => g.jid === c.req.query("group"))?.jid;
    const doneParam = c.req.query("done");
    const doneState = tab === "done" ? DONE_STATES.find((st) => st === doneParam) : undefined;
    const q = str(c.req.query("q"), 100);
    const applications = repo.searchApplications({ states: doneState ? [doneState] : TABS[tab].states, groupJid: group, q });
    const timing = settings.timing();
    const now = repo.now();
    const endingActions = tab === "done" ? repo.endingActions(applications.map((a) => a.id)) : undefined;
    const off = settings.receiveOffPeriods();
    const receivingOff = settings.receivingOff();
    return c.html(
      homePage(ctx(c), {
        tab,
        doneState,
        q,
        group,
        groups: groups.map((g) => ({ jid: g.jid, name: g.name })),
        counts: repo.countByState(),
        applications,
        canBulkApprove: roleMay(c.get("role"), "approve", perms()),
        endings: endingActions ? new Map(applications.map((a) => [a.id, howItEnded(a, endingActions.get(a.id) ?? [], timing.replyDeadlineHours)])) : undefined,
        timeLeft:
          tab === "waiting"
            ? new Map(
                applications.map((a) => {
                  // Already decided (by the bot at the deadline, or by you), waiting its random time before WhatsApp is told.
                  const op = repo.pendingGroupOpFor(a.id);
                  if (op) {
                    const about = `waiting its random time, about ${formatLocal(op.notBefore ?? op.createdAt, config.TZ)}`;
                    if (op.eventAction === "expired") return [a.id, `Time's up. Rejection ${about}`];
                    const who = op.actor === "agent" ? "the AI agent" : "you";
                    return [a.id, `${op.action === "reject" ? "Rejected" : "Approved"} by ${who}, ${about}`];
                  }
                  return [a.id, timeLeftText(a, now, timing.replyDeadlineHours, off, receivingOff)];
                }),
              )
            : undefined,
      }),
    );
  });

  const groupName = (jid: string) => settings.groups.get(jid)?.name ?? jid;

  /** The checks shown on an application page: blacklist, same ID or phone as someone else, near a blacklisted entry. */
  const warningsFor = (application: NonNullable<ReturnType<typeof repo.getApplication>>): string[] => {
    const warnings = reviewWarnings({
      sameAndrewId: application.andrewId ? repo.othersWithAndrewId(application.andrewId, application.id) : [],
      samePhone: application.phone ? repo.othersWithPhone(application.phone, application.id) : [],
      nearBlacklisted: nearBlacklist(repo.listBlacklist(), { phone: application.phone, andrewId: application.andrewId }),
    });
    const blacklisted = repo.findBlacklisted({ phone: application.phone, andrewId: application.andrewId, groupJid: application.groupJid });
    if (blacklisted) {
      warnings.unshift(`On the blacklist: ${blacklisted.reason ?? "no reason given"} (their ${blacklisted.kind === "phone" ? "phone number" : "ID"}).`);
    }
    return warnings;
  };

  const showApplication = (c: Context<Env>, id: number, extra: { notice?: string; error?: string } = {}, status: 200 | 400 | 409 | 502 = 200) => {
    const application = repo.getApplication(id);
    if (!application) return c.html(errorPage(ctx(c), "Not found", `There is no Applicant #${id}.`, { href: "/", label: "Back to applications" }), 404);
    const warnings = warningsFor(application);
    return c.html(
      applicationPage(
        { ...ctx(c), marker: newMarkerCode((n) => randomBytes(n)) },
        {
          app: application,
          groupName: groupName(application.groupJid),
          history: historyLines(repo.listEvents(id), repo.pendingForApplication(id, MAX_SEND_ATTEMPTS), (iso) => formatClock(iso, config.TZ)),
          messages: repo.listMessages(id),
          fields: settings.groups.formFor(application.groupJid),
          edits: repo.listFieldEdits(id),
          // While an approve or reject waits in the WhatsApp queue, nothing else can be decided.
          queuedOp: queuedOpInfo(id),
          actions: repo.pendingGroupOpFor(id) ? [] : availableActions(application.state, c.get("role"), perms()),
          warnings,
          canMessage: c.get("role") === "user",
          ending: isOpen(application.state) ? undefined : howItEnded(application, repo.endingActions([id]).get(id) ?? [], settings.timing().replyDeadlineHours),
          ...extra,
        },
      ),
      status,
    );
  };

  const queuedOpInfo = (id: number) => {
    const op = repo.pendingGroupOpFor(id);
    return op ? { action: op.action, at: op.notBefore ?? op.createdAt } : undefined;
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
    if (repo.pendingGroupOpFor(id)) return c.html(errorPage(ctx(c), "Not possible", "This application is already waiting in the WhatsApp queue.", back), 409);
    const problem = checkAction(role, application.state, action, note);
    if (problem) return c.html(errorPage(ctx(c), "Not possible", problem.text, back), problem.status);
    const rejected = settings.groups.get(application.groupJid)?.texts.rejected;
    return c.html(
      confirmPage(ctx(c), {
        app: application,
        action,
        note,
        approvedMessage: action === "approve" ? bot.decisionMessage(application, "approved") : undefined,
        reject:
          action === "reject" && role === "user"
            ? { rejectionText: bot.groupText(application.groupJid, (tx) => tx.rejected.text), sendByDefault: !!rejected?.on }
            : undefined,
      }),
    );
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
    if (repo.pendingGroupOpFor(id)) return showApplication(c, id, { error: "This application is already waiting in the WhatsApp queue. Nothing was changed." }, 409);
    const problem = checkAction(role, application.state, action, note ?? "");
    if (problem) return c.html(errorPage(ctx(c), "Not possible", `${problem.text} Nothing was changed.`, { href: `/applications/${id}`, label: `Back to Applicant #${id}` }), problem.status);

    const sendMessage = role === "user" && action === "reject" && body.send_message === "1";
    const messageText = str(body.message_text, 2000);
    if (sendMessage && !messageText) return showApplication(c, id, { error: "The rejection message is empty. Nothing was changed." }, 400);
    const result = await performAction(deps, id, action, role, note, {
      alsoBlacklist: role === "user" && action === "reject" && body.also_blacklist === "1",
      message: sendMessage ? messageText : null,
    });
    if (result.ok) return c.redirect(`/applications/${id}?done=${result.queued ? "queued" : action}`, 303);
    return showApplication(c, id, { error: result.error }, result.status);
  });

  /** Why this role can't do this action now, or undefined if it can. The server always checks. */
  const checkAction = (role: Role, state: State, action: DashboardAction, note: string): { text: string; status: 400 | 403 | 409 } | undefined => {
    if (!mayActOn(role, state, action, perms())) return { text: role === "agent" ? "The AI agent view can't do this." : "That isn't possible for this application.", status: 403 };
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
    if (!isOpen(application.state)) return showApplication(c, id, { error: "This application is closed, so its fields can't be changed. Nothing was saved." }, 409);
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
        return showApplication(c, id, { error: `"${f.label}" doesn't look right${f.type === "andrew_id" ? " (an ID is letters and digits, starting with a letter)" : f.type === "year" ? " (use a 4-digit year)" : ""}. Nothing was saved.` }, 400);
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

  // ── Message applicant (user only) ─────────────────────────────────────────

  app.get("/applications/:id/message", userOnly, (c) => {
    const id = parseId(c.req.param("id"));
    const application = id === undefined ? undefined : repo.getApplication(id);
    if (!application) return c.notFound();
    const text = str(c.req.query("text"), 2000);
    if (!text) return showApplication(c, application.id, { error: "Write the message first." }, 400);
    if (application.requesterJid === WIPED) return showApplication(c, application.id, { error: "Their WhatsApp ID was deleted after the retention period." }, 409);
    return c.html(messageConfirmPage(ctx(c), { app: application, text }));
  });

  app.post("/applications/:id/message", userOnly, async (c) => {
    const id = parseId(c.req.param("id"));
    const application = id === undefined ? undefined : repo.getApplication(id);
    if (!application) return c.notFound();
    const text = str((await c.req.parseBody()).text, 2000);
    if (!text || application.requesterJid === WIPED) return showApplication(c, application.id, { error: "Nothing to send. Nothing was changed." }, 400);
    repo.enqueue({ kind: "message", toJid: application.requesterJid, body: text, applicationId: application.id });
    repo.addEvent(application.id, "user", "message_queued", "A message from the user was queued");
    return c.redirect(`/applications/${application.id}?done=message`, 303);
  });

  // ── Bulk approve ──────────────────────────────────────────────────────────

  const bulkIds = (values: unknown): number[] => {
    const list = Array.isArray(values) ? values : values === undefined ? [] : [values];
    return [...new Set(list.map((v) => parseId(typeof v === "string" ? v : undefined)).filter((v): v is number => v !== undefined))].slice(0, 100);
  };

  app.get("/bulk-approve/confirm", (c) => {
    if (!roleMay(c.get("role"), "approve", perms())) return c.html(errorPage(ctx(c), "Not possible", "The AI agent view can't do this."), 403);
    const apps = bulkIds(c.req.queries("id")).map((i) => repo.getApplication(i)).filter((a): a is NonNullable<typeof a> => !!a && a.state === "NEEDS_REVIEW");
    if (apps.length === 0) return c.html(errorPage(ctx(c), "Nothing selected", "Tick at least one applicant in Needs review.", { href: "/?tab=review", label: "Back to Needs review" }), 400);
    return c.html(bulkConfirmPage(ctx(c), { apps, groupName }));
  });

  app.post("/bulk-approve", async (c) => {
    const role = c.get("role");
    if (!roleMay(role, "approve", perms())) return c.html(errorPage(ctx(c), "Not possible", "The AI agent view can't do this."), 403);
    const body = await c.req.parseBody({ all: true });
    const note = str(body.note, MAX_NOTE) || null;
    const ids = bulkIds(body.id);
    if (role === "agent" && !note) {
      const apps = ids.map((i) => repo.getApplication(i)).filter((a): a is NonNullable<typeof a> => !!a && a.state === "NEEDS_REVIEW");
      return c.html(bulkConfirmPage(ctx(c), { apps, groupName, error: "Write a note saying what you checked." }), 400);
    }
    const results: { id: number; ok: boolean; error?: string; queued?: string }[] = [];
    for (const id of ids) {
      const application = repo.getApplication(id);
      if (!application || application.state !== "NEEDS_REVIEW") {
        results.push({ id, ok: false, error: "it is no longer in Needs review" });
        continue;
      }
      // The AI agent never approves past a warning it hasn't seen: those need their own page.
      if (role === "agent" && warningsFor(application).length > 0) {
        results.push({ id, ok: false, error: "it has a warning (same ID or phone as someone else, or near the blacklist): open it and review it on its own" });
        continue;
      }
      const r = await performAction(deps, id, "approve", role, note);
      results.push(r.ok ? { id, ok: true, ...(r.queued ? { queued: r.queued } : {}) } : { id, ok: false, error: r.error });
    }
    return c.html(bulkResultPage(ctx(c), results));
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

  // ── Summary: numbers per group (counts only) ──────────────────────────────

  app.get("/summary", async (c) => {
    const period: Period = isPeriod(c.req.query("period")) ? (c.req.query("period") as Period) : "all";
    const since = periodStart(period, repo.now());
    const apps = repo.listApplications(undefined, -1).filter((a) => !since || a.requestedAt >= since);
    const closed = apps.filter((a) => !isOpen(a.state)).map((a) => a.id);
    const actions = repo.endingActions(closed);
    const deadline = settings.timing().replyDeadlineHours;
    const { total, groups } = summarize(apps.map((a) => ({ app: a, ending: isOpen(a.state) ? undefined : howItEnded(a, actions.get(a.id) ?? [], deadline) })));
    // Names: as set up in Settings, else as WhatsApp calls the group (if connected), else a short ID.
    const known = groupCache?.groups ?? [];
    const labels = groupLabels(groups.map((g) => ({ jid: g.jid, name: settings.groups.get(g.jid)?.name ?? known.find((k) => k.jid === g.jid)?.name })));
    const entries = repo.listBlacklist();
    const lastHitAt = entries.map((e) => e.lastHitAt ?? "").sort().at(-1) || null;
    return c.html(
      summaryPage(ctx(c), {
        period,
        total,
        groups: groups.map((g) => ({ ...g, label: labels.get(g.jid) ?? g.jid, screened: settings.groups.isEnabled(g.jid) })),
        blacklist: {
          entries: entries.length,
          hits: entries.reduce((n, e) => n + (e.hits ?? 0), 0),
          lastHitAt,
        },
      }),
    );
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
    if (!isBlacklistKind(kind)) return fail("Choose a kind: phone number or ID.");
    const value = normalizeBlacklistValue(kind, str(body.value, 100));
    if (!value) {
      return fail(kind === "phone" ? "That is not a valid phone number. Use digits with the country code, e.g. 97412345678." : "That is not a valid ID.");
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
    const timing = settings.timing();
    const due = nextDueAt(repo, timing, config.TZ, deps.protection);
    // Each waiting approval or rejection, soonest first, with about when it goes to WhatsApp.
    const opWait = bot.groupOpWaitUntil()?.toISOString();
    const ops = repo
      .pendingGroupOps()
      .map((o) => ({ to: `Applicant #${o.applicationId}`, action: o.action, at: [o.notBefore ?? o.createdAt, opWait ?? ""].sort().at(-1)! }))
      .sort((a, b) => a.at.localeCompare(b.at));
    const nextOp = ops[0]?.at;
    const done = c.req.query("done");
    return c.html(
      statusPage(ctx(c), {
        link: wa.linkStatus(),
        linkedNumber: linkedNumber(),
        groups: await groupHealth(),
        outbox: {
          waiting: repo.countUnsent(MAX_SEND_ATTEMPTS),
          failed: repo.countFailed(MAX_SEND_ATTEMPTS),
          sentToday: sentTodayCount(repo, config.TZ),
          maxPerDay: settings.dailyCap(),
          warmupDay: settings.warmupDay(),
          quietUntil: quietHoursEnd(now, config.TZ, timing.quietHours)?.toISOString(),
          nextDue: due ? (due.getTime() <= now.getTime() ? "now" : due.toISOString()) : undefined,
        },
        daily: {
          todaysFajr: formatLocal(todays.toISOString(), config.TZ),
          lastRun: lastRunAt ? formatLocal(lastRunAt, config.TZ) : undefined,
          nextRun: next === "due" ? "due" : formatLocal(next.toISOString(), config.TZ),
        },
        protection: deps.protection?.status(),
        waitingList: waitingList(now, timing),
        openers: deps.protection?.openerStatus(timing, config.TZ),
        groupOps: { waiting: ops.length, nextAt: nextOp, delayMin: timing.decisionDelayMin, list: ops },
        switches: {
          sendingOff: deps.protection?.sendingOff() ?? false,
          receivingOffSince: settings.receivingOffSince(),
          held: repo.countHeldIncoming(),
          afterConnectMin: timing.afterConnectMin,
        },
        ...(statusNotice(done) ? { notice: statusNotice(done) } : {}),
      }),
    );
  });

  /** The line shown after a button on the Status page. */
  const statusNotice = (done: string | undefined): string | undefined => {
    const until = deps.protection?.allBlockedUntil();
    const wait = until ? `Nothing goes out until ${formatClock(until.toISOString(), config.TZ)}, then messages go out slowly, one by one.` : "Messages go out slowly, one by one.";
    switch (done) {
      case "resumed":
        return "Sending resumed.";
      case "started":
        return `Sending started. ${wait}`;
      case "started_paused":
        return `Start sending is done, but sending stays paused because of the ban risk (a logout counts high). Resume it under Ban protection once the score is below 40; it goes down by itself.`;
      case "sending_on":
        return `Sending is on again. ${wait}`;
      case "sending_off":
        return "Sending is off. Messages, approvals and rejections wait here until you turn it back on. Nothing is lost.";
      case "receiving_on":
        return "Replies are on again. Anything that came in while they were off is being handled now, with the usual random waits.";
      case "receiving_off":
        return "Replies are off. New messages and join requests are kept, not read and not answered, and nobody's 3 days run until you turn replies back on.";
      default:
        return undefined;
    }
  };

  /** Every waiting message with about when it would go out (Status). Applicants by number only. */
  const waitingList = (now: Date, timing: ReturnType<typeof settings.timing>) => {
    const list = repo.listUnsent(MAX_SEND_ATTEMPTS);
    if (list.length === 0) return [];
    const p = deps.protection;
    const hold = p?.allBlockedUntil();
    const gated = !!p?.status().gate;
    // With the gate closed, assume "Start sending" is pressed now: then the usual wait after it.
    const afterStart = ((timing.afterConnectMin.min + timing.afterConnectMin.max) / 2) * 60_000;
    const startAt = gated ? new Date(now.getTime() + afterStart) : hold && hold > now ? hold : now;
    const quietEnd = quietHoursEnd(startAt, config.TZ, timing.quietHours);
    const mid = (r: { min: number; max: number }) => (r.min + r.max) / 2;
    const meta = (k: string) => (repo.getMeta(k) ? new Date(repo.getMeta(k)!) : undefined);
    const times = projectSends({
      tz: config.TZ,
      quiet: timing.quietHours,
      messages: list.map((m) => ({ id: m.id, cold: m.cold, due: new Date(m.notBefore ?? m.createdAt) })),
      startAt: quietEnd ?? startAt,
      afterPause: gated || !!p?.pausedReason() || (!!hold && hold > now) || !!quietEnd || !!repo.getMeta("outbox_blocked"),
      nextWarmAt: meta(NEXT_WARM_KEY),
      nextColdAt: latest([meta(NEXT_COLD_KEY), p?.coldBlockedUntil()]),
      warmGapMin: mid(timing.warmDelayMin),
      coldGapMin: mid(timing.coldGapMin),
      firstColdMin: mid(timing.releaseColdMin),
    });
    return list.map((m) => ({
      kind: kindLabel(m.kind),
      to: m.applicationId !== null ? `Applicant #${m.applicationId}` : m.kind === "summary" || m.kind === "alert" ? "you (the admin)" : "someone",
      cold: m.cold,
      at: p?.pausedReason() && !gated ? undefined : times.get(m.id)?.toISOString(),
    }));
  };

  // "Start sending" after a new link or a logout (user only).
  app.post("/status/start", userOnly, (c) => {
    const r = deps.protection?.startSending();
    repo.addEvent(null, "user", "sending_started", "Sending started from the Status page");
    return c.redirect(`/status?done=${r?.stillPaused ? "started_paused" : "started"}`, 303);
  });

  // The "Send messages" switch (user only). Off holds everything that goes to WhatsApp.
  app.post("/status/sending", userOnly, async (c) => {
    const body = await c.req.parseBody();
    const on = body["on"] === "1";
    if (!deps.protection) return c.redirect("/status", 303);
    if (deps.protection.sendingOff() !== !on) {
      deps.protection.setSending(on);
      repo.addEvent(null, "user", on ? "sending_on" : "sending_off", on ? "Sending turned on from the Status page" : "Sending turned off from the Status page");
    }
    return c.redirect(`/status?done=${on ? "sending_on" : "sending_off"}`, 303);
  });

  // The "Reply to messages and requests" switch (user only).
  app.post("/status/receiving", userOnly, async (c) => {
    const body = await c.req.parseBody();
    const on = body["on"] === "1";
    const { changed, handled } = await bot.setReceiving(on);
    if (changed) {
      repo.addEvent(
        null,
        "user",
        on ? "receiving_on" : "receiving_off",
        on ? `Replies turned on from the Status page (${handled} kept messages and requests handled)` : "Replies turned off from the Status page",
      );
    }
    return c.redirect(`/status?done=${on ? "receiving_on" : "receiving_off"}`, 303);
  });

  // "Resume sending" after an automatic pause (user only). Works only below a score of 40.
  app.post("/status/resume", userOnly, (c) => {
    const result = deps.protection?.resume() ?? { ok: true as const };
    if (!result.ok) return c.html(errorPage(ctx(c), "Not yet", result.error, { href: "/status", label: "Back to Status" }), 409);
    repo.addEvent(null, "user", "sending_resumed", "Sending resumed from the Status page");
    return c.redirect("/status?done=resumed", 303);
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
  const settingsRows = async (force = false): Promise<{ rows: GroupListRow[]; error?: string }> => {
    const { groups, error } = await loadGroups(force);
    const configured = settings.groups.list();
    const base: GroupRow[] = (groups ?? []).map((g) => {
      const conf = configured.find((x) => x.jid === g.jid);
      return { jid: g.jid, whatsappName: g.name, info: g, enabled: !!conf?.enabled, name: conf?.name };
    });
    for (const conf of configured) if (!base.some((r) => r.jid === conf.jid)) base.push({ jid: conf.jid, whatsappName: undefined, enabled: conf.enabled, name: conf.name });
    const labels = groupLabels(base.map((r) => ({ jid: r.jid, name: r.whatsappName ?? r.name })));
    const connected = !!groups;
    const rows = base.map((r) => ({ ...r, label: labels.get(r.jid) ?? r.jid, cannotSwitchOn: cannotSwitchOn({ connected, info: r.info }) }));
    return { rows, ...(error ? { error } : {}) };
  };

  const doneNotice = (c: Context<Env>) => {
    const done = c.req.query("done");
    return done && DONE_MESSAGES[done] ? { notice: DONE_MESSAGES[done] } : {};
  };

  const showGroups = async (
    c: Context<Env>,
    search: { q: string; adminOnly: boolean; searched: boolean },
    extra: { notice?: string; error?: string } = {},
    status: 200 | 400 = 200,
    force = false,
  ) => {
    const { rows, error } = await settingsRows(force);
    const others = rows.filter((r) => !r.enabled);
    return c.html(
      groupsSettingsPage(ctx(c), {
        screened: rows.filter((r) => r.enabled),
        otherCount: others.length,
        results: search.searched ? filterGroups(others.map((r) => ({ ...r, botIsAdmin: r.info?.botIsAdmin })), search) : undefined,
        search: { q: search.q, adminOnly: search.adminOnly },
        groupsError: error,
        ...extra,
      }),
      status,
    );
  };

  const searchFrom = (get: (k: string) => unknown) => {
    const q = str(get("q"), 100);
    const adminOnly = get("admin") === "1";
    return { q, adminOnly, searched: get("search") === "1" || !!q || adminOnly };
  };

  app.get("/settings", (c) => showGroups(c, searchFrom((k) => c.req.query(k)), doneNotice(c), 200, c.req.query("refresh") === "1"));

  // Switch screening on or off for one group. Easy to undo, so no confirm page.
  app.post("/settings/groups/toggle", async (c) => {
    const body = await c.req.parseBody();
    const search = searchFrom((k) => body[k]);
    const jid = str(body.jid, 100);
    const on = body.enable === "1";
    // Switching on: ask WhatsApp again, in case admin or approval changed in the last minute.
    const { rows } = await settingsRows(on);
    const row = rows.find((r) => r.jid === jid);
    if (!row) return showGroups(c, search, { error: "That group is not in the list." }, 400);
    if (on && row.cannotSwitchOn) return showGroups(c, search, { error: `Screening was not switched on for ${row.label}: ${row.cannotSwitchOn}.` }, 400);
    settings.groups.save(jid, { enabled: on, ...(row.name ? {} : { name: row.whatsappName || "our group" }) });
    const open = repo.listOpenApplications().filter((a) => a.groupJid === jid).length;
    repo.addEvent(null, "user", "settings_changed", `Screening ${on ? "on" : "off"} for ${row.label}`);
    logger.info({ group: jid, enabled: on }, "group screening changed");
    const notice = on
      ? `Screening is on for ${row.label}.`
      : `Screening is off for ${row.label}. Its join requests are now ignored.${open ? ` ${open} open application(s) stay; you can still decide them.` : ""}`;
    return showGroups(c, search, { notice });
  });

  const groupForEditing = async (jid: string) => {
    const { rows } = await settingsRows();
    const row = rows.find((r) => r.jid === jid);
    if (!row) return undefined;
    const conf = settings.groups.get(jid) ?? {
      jid,
      enabled: false,
      name: row.whatsappName || "our group",
      form: settings.groups.formFor(jid),
      texts: parseStoredTexts(null),
    };
    const botPhone = wa.ownJids().map((j) => phoneFromPnJid(j)).find((p) => !!p);
    return {
      row,
      label: row.label,
      conf,
      deadline: formatDeadline(settings.timing().replyDeadlineHours),
      joinText: botPhone ? joinText(botPhone, conf.name) : undefined,
    };
  };

  app.get("/settings/groups/:jid", async (c) => {
    const found = await groupForEditing(c.req.param("jid"));
    if (!found) return c.notFound();
    return c.html(groupSettingsPage(ctx(c), { ...found, ...doneNotice(c) }));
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
      intro2: t("intro2"),
      intro3: t("intro3"),
      openers: typeof b.openers === "string" ? parseOpeners(str(b.openers, 4000)) : undefined,
      // No longer on the page (reminders aren't sent): keep what's saved.
      reminder: b.reminder === undefined ? found.conf.texts.reminder : t("reminder"),
      received: t("received"),
      alsoReceived: t("alsoReceived"),
      approved: { on: b.approved_on === "1", text: t("approved") },
      rejected: { on: b.rejected_on === "1", text: t("rejected") },
      expired: { on: b.expired_on === "1", text: t("expired") },
    });
    if (!result.ok) return c.html(groupSettingsPage(ctx(c), { ...found, error: `Not saved. ${result.error}` }), 400);
    settings.groups.save(jid, { name, texts: result.texts, ...(settings.groups.get(jid) ? {} : { form: found.conf.form }) });
    repo.addEvent(null, "user", "settings_changed", `Messages changed for ${found.label}`);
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
    repo.addEvent(null, "user", "settings_changed", `Form fields for ${found.label}: ${result.fields.map((f) => f.label).join(", ")}`);
    return c.redirect(`/settings/groups/${encodeURIComponent(jid)}?done=form`, 303);
  });

  const showTiming = (c: Context<Env>, extra: { notice?: string; error?: string } = {}, status: 200 | 400 = 200) => {
    const timing = settings.timing();
    return c.html(
      timingPage(ctx(c), {
        timing,
        advancedChanged: advancedTimingChanged(timing, settings.defaultTiming()) || !settings.warmupEnabled(),
        warmup: { enabled: settings.warmupEnabled(), day: settings.warmupDay(), cap: settings.dailyCap() },
        ...extra,
      }),
      status,
    );
  };

  app.get("/settings/timing", (c) => showTiming(c, doneNotice(c)));

  app.post("/settings/timing", async (c) => {
    const body = await c.req.parseBody();
    const flat: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) if (typeof v === "string") flat[k] = v;
    const result = validateTiming(flat);
    if (!result.ok) return showTiming(c, { error: `Timing not saved. ${result.errors.join(" ")}` }, 400);
    settings.setTiming(result.timing);
    const warmupOn = body.warmup_enabled === "1";
    settings.setWarmupEnabled(warmupOn);
    if (body.warmup_start_now === "1") settings.startWarmup();
    repo.addEvent(null, "user", "settings_changed", `Timing changed; warm-up ${warmupOn ? "on" : "off"}${body.warmup_start_now === "1" ? ", started now" : ""}`);
    return c.redirect("/settings/timing?done=timing", 303);
  });

  const showAlerts = (c: Context<Env>, extra: { notice?: string; error?: string } = {}, status: 200 | 400 = 200) =>
    c.html(alertsPage(ctx(c), { alertUrl: settings.alertUrl(), notifyAdminOnReview: settings.notifyAdminOnReview(), ...extra }), status);

  app.get("/settings/alerts", (c) => showAlerts(c, doneNotice(c)));

  app.post("/settings/alerts", async (c) => {
    const body = await c.req.parseBody();
    const url = str(body.alert_url, 500);
    if (url) {
      let ok = false;
      try {
        ok = ["https:", "http:"].includes(new URL(url).protocol);
      } catch {
        ok = false;
      }
      if (!ok) return showAlerts(c, { error: "The alert URL must start with https:// (or http://)." }, 400);
    }
    settings.setAlertUrl(url || undefined);
    settings.setNotifyAdminOnReview(body.notify_review === "1");
    repo.addEvent(null, "user", "settings_changed", `Alerts ${url ? "on" : "off"}; WhatsApp on review ${body.notify_review === "1" ? "on" : "off"}`);
    return c.redirect("/settings/alerts?done=saved", 303);
  });

  app.get("/settings/agent", (c) => c.html(agentPage(ctx(c), { agentMayReject: perms().agentMayReject, ...doneNotice(c) })));

  app.post("/settings/agent", async (c) => {
    const on = (await c.req.parseBody()).agent_may_reject === "1";
    repo.setMeta("agent_may_reject", on ? "1" : "0");
    repo.addEvent(null, "user", "settings_changed", `AI agent may reject: ${on ? "yes" : "no"}`);
    return c.redirect("/settings/agent?done=saved", 303);
  });

  // ── Export and import (user only) ─────────────────────────────────────────

  const today = () => localDate(repo.now(), config.TZ);
  const download = (c: Context<Env>, filename: string, type: string, body: string) => {
    c.header("Content-Type", `${type}; charset=utf-8`);
    c.header("Content-Disposition", `attachment; filename="${filename}"`);
    return c.body(body);
  };

  app.get("/export", (c) => c.html(exportPage(ctx(c))));

  app.get("/export/blacklist.csv", (c) =>
    download(
      c,
      `bawwab-blacklist-${today()}.csv`,
      "text/csv",
      toCsv(BLACKLIST_CSV_HEADER, repo.listBlacklist().map((e) => [e.kind, e.value, e.groupJid ?? "", e.reason ?? "", e.createdAt])),
    ),
  );

  app.get("/export/blacklist.json", (c) =>
    download(
      c,
      `bawwab-blacklist-${today()}.json`,
      "application/json",
      JSON.stringify(
        {
          format: BLACKLIST_FORMAT,
          version: SETTINGS_VERSION,
          exportedAt: repo.now().toISOString(),
          entries: repo.listBlacklist().map((e) => ({ kind: e.kind, value: e.value, groupJid: e.groupJid, reason: e.reason, createdAt: e.createdAt })),
        },
        null,
        2,
      ),
    ),
  );

  app.get("/export/settings.json", (c) =>
    download(
      c,
      `bawwab-settings-${today()}.json`,
      "application/json",
      JSON.stringify(
        {
          format: SETTINGS_FORMAT,
          version: SETTINGS_VERSION,
          exportedAt: repo.now().toISOString(),
          groups: settings.groups.list().map((g) => ({ jid: g.jid, enabled: g.enabled, name: g.name, form: g.form, texts: g.texts })),
          timing: settings.timing(),
          agentMayReject: perms().agentMayReject,
        },
        null,
        2,
      ),
    ),
  );

  app.get("/export/decisions", (c) => c.html(decisionsWarningPage(ctx(c))));

  // The file is a POST from the warning page, so another website can't start the download (the form check covers it).
  app.get("/export/decisions.csv", (c) => c.redirect("/export/decisions", 303));
  app.post("/export/decisions.csv", (c) => {
    repo.addEvent(null, "user", "export", "Decisions CSV downloaded (contains personal data)");
    return download(
      c,
      `bawwab-decisions-${today()}.csv`,
      "text/csv",
      toCsv(
        ["applicant", "group_jid", "group_name", "state", "requested_at", "decided_at", "decided_by", "name", "andrew_id", "grad_year", "phone"],
        repo.listDecided().map((a) => [a.id, a.groupJid, groupName(a.groupJid), a.state, a.requestedAt, a.decidedAt, a.decidedBy, a.name, a.andrewId, a.gradYear, a.phone]),
      ),
    );
  });

  app.post("/import", async (c) => {
    const body = await c.req.parseBody();
    const file = body.file;
    if (!(file instanceof File) || file.size === 0) return c.html(exportPage(ctx(c), { error: "Choose a file to import." }), 400);
    if (file.size > 2_000_000) return c.html(exportPage(ctx(c), { error: "That file is too big (more than 2 MB)." }), 400);
    const parsed = parseImportFile(await file.text());
    if (parsed.kind === "error") return c.html(exportPage(ctx(c), { error: parsed.error }), 400);
    if (parsed.kind === "blacklist") {
      const existing = new Set(repo.listBlacklist().map((e) => `${e.kind}:${e.value}`));
      const seen = new Set<string>();
      const fresh = parsed.entries.filter((e) => {
        const key = `${e.kind}:${e.value}`;
        if (existing.has(key) || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      const id = repo.addPendingImport("blacklist", fresh);
      return c.html(importPreviewPage(ctx(c), { id, kind: "blacklist", fresh, duplicates: parsed.entries.length - fresh.length, skipped: parsed.skipped }));
    }
    const known = new Set(settings.groups.list().map((g) => g.jid));
    const id = repo.addPendingImport("settings", parsed.settings);
    return c.html(
      importPreviewPage(ctx(c), {
        id,
        kind: "settings",
        added: parsed.settings.groups.filter((g) => !known.has(g.jid)),
        updated: parsed.settings.groups.filter((g) => known.has(g.jid)),
        timing: !!parsed.settings.timing,
        agent: parsed.settings.agentMayReject,
        skipped: parsed.skipped,
      }),
    );
  });

  app.post("/import/:id/apply", (c) => {
    const id = parseId(c.req.param("id"));
    const pending = id === undefined ? undefined : repo.takePendingImport(id);
    if (!pending) return c.html(exportPage(ctx(c), { error: "That import is gone (already done, or older than a day). Upload the file again." }), 409);
    if (pending.kind === "blacklist") {
      let added = 0;
      for (const e of pending.payload as ImportedBlacklistEntry[]) if (repo.addBlacklist(e.kind, e.value, e.reason, e.groupJid)) added++;
      repo.addEvent(null, "user", "import", `Blacklist import: ${added} entr${added === 1 ? "y" : "ies"} added`);
      return c.html(exportPage(ctx(c), { notice: `Imported: ${added} blacklist entr${added === 1 ? "y" : "ies"} added.` }));
    }
    const imported = pending.payload as ImportedSettings;
    for (const g of imported.groups) settings.groups.save(g.jid, { enabled: g.enabled, name: g.name, form: g.form, texts: g.texts });
    if (imported.timing) settings.setTiming(imported.timing);
    if (imported.agentMayReject !== undefined) repo.setMeta("agent_may_reject", imported.agentMayReject ? "1" : "0");
    repo.addEvent(null, "user", "import", `Settings import: ${imported.groups.length} group(s)${imported.timing ? ", timing" : ""}`);
    return c.html(exportPage(ctx(c), { notice: `Imported: ${imported.groups.length} group(s)${imported.timing ? " and the timing" : ""}.` }));
  });

  return app;

  async function performAction(
    d: WebDeps,
    id: number,
    action: DashboardAction,
    actor: Role,
    note: string | null,
    opts: { alsoBlacklist?: boolean; message?: string | null } = {},
  ): Promise<{ ok: true; queued?: string | undefined } | { ok: false; error: string; status: 409 | 502 }> {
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
    const application = d.repo.getApplication(id)!;
    const result = await bot.decide(id, action === "approve" ? "approve" : "reject", target, {
      actor,
      action: action === "approve" ? "approved" : opts.alsoBlacklist ? "rejected_and_blacklisted" : "rejected",
      detail: note,
      note,
      // Approve: the group's approved message if it's on. Reject: only what the user chose on the confirm page.
      message: action === "approve" ? (bot.decisionMessage(application, "approved") ?? null) : (opts.message ?? null),
    });
    if (opts.alsoBlacklist && (result.ok || result.cancelled)) {
      const reason = note ?? "Rejected and blacklisted from the dashboard";
      if (application.phone && d.repo.addBlacklist("phone", application.phone, reason)) {
        d.repo.addEvent(id, actor, "blacklist_add", `phone ${application.phone}`);
      }
      if (application.andrewId && d.repo.addBlacklist("andrew_id", application.andrewId, reason)) {
        d.repo.addEvent(id, actor, "blacklist_add", "Their ID was added to the blacklist");
      }
    }
    if (result.ok) return { ok: true, queued: result.queued };
    return { ok: false, error: result.error, status: result.cancelled ? 409 : 502 };
  }
}

export function startServer(app: Hono<Env>, host: string, port: number, logger: Logger): ServerType {
  return serve({ fetch: app.fetch, hostname: host, port }, (info) => {
    logger.info(`Dashboard listening on http://${info.address}:${info.port}`);
  });
}
