# Bawwab: plan and spec

Bawwab (بوّاب, "gatekeeper") is a self-hosted bot that screens people who ask to join a WhatsApp group. When someone requests to join, the bot messages them privately, collects their name, Andrew ID and graduation year, and puts them in a dashboard. A reviewer (Mo, or Claude in Chrome using `REVIEW.md`) checks them against the CMU directory and approves or rejects from the dashboard. People who never reply are rejected automatically after 3 days. Blacklisted people are rejected right away.

Open source: anyone should be able to clone it, fill in `.env`, and run it for their own group.

## 1. Locked decisions

| Topic | Decision |
|---|---|
| WhatsApp | Baileys (`baileys@7.0.2`), unofficial. Dedicated prepaid number. Bot number must be a group admin; group must have "Approve new participants" on. |
| Runtime | Node 24 LTS, TypeScript (strict), ESM |
| Shape | **One process**: bot + web dashboard + scheduler. The approve button calls Baileys directly; no second service. |
| Web | Hono with `@hono/node-server`, server-rendered HTML, a little CSS, no client JS needed |
| DB | SQLite via `better-sqlite3`, one file in `data/` |
| Logs | `pino` (Baileys already uses it) |
| Prayer times | `adhan` with `CalculationMethod.Qatar()` |
| Config | `.env` validated with `zod` at startup; crash with a clear message if invalid |
| Tests | `vitest` |
| Access | Dashboard bound to `127.0.0.1` only, exposed to the tailnet with `tailscale serve`. No login: Tailscale is the lock. LAN devices cannot reach it. |
| Verification | Directory check only (no email codes). Done by a reviewer, not by the bot. |
| Scope | One group per deployment |

## 2. Flow and states

Every application is in exactly one state.

```
join request ──► blacklisted? ──yes──► REJECTED (silently, no message)
                     │no
                     ▼
               WAITING_REPLY  ── bot sends the intro message (via outbox)
                │        │
   valid reply  │        │ no reply for 72h (checked at Fajr)
                ▼        ▼
         NEEDS_REVIEW   EXPIRED (rejected in WhatsApp, no message)
          │   │   │
  approve │   │   │ flag
          ▼   │   ▼
   APPROVED   │  FLAGGED (needs Mo) ──► APPROVED / REJECTED
              ▼
           REJECTED

Any open state ──► CANCELLED  (applicant withdrew, or an admin handled it in WhatsApp directly)
```

- Open states: `WAITING_REPLY`, `NEEDS_REVIEW`, `FLAGGED`. At most one open application per person (partial unique index).
- Blacklist hit at reply time (Andrew ID is blacklisted) also goes straight to `REJECTED`.
- `NEEDS_REVIEW` and `FLAGGED` never expire: the applicant did their part.
- A person who was rejected or expired can request again and gets a new application. Blacklisted people cannot.
- Approve and reject in WhatsApp happen through `groupRequestParticipantsUpdate`. If WhatsApp says the request no longer exists, mark `CANCELLED` and show that in the dashboard.
- Joins approved by a human admin inside WhatsApp: detect via participant events and mark `APPROVED` with actor `whatsapp`.

## 3. Messages

Text lives in one file (`src/bot/messages.ts`) so others can edit it. `{GROUP_NAME}` comes from `.env`. No exclamation marks.

**Intro** (sent once, when the request arrives):
```
Assalamu alaikum,
Thank you for your interest in joining {GROUP_NAME}.

To confirm you're a CMU student, please copy this message, fill it in, and send it back:

Name:
Andrew ID (the part before @andrew.cmu.edu):
Graduation year:

If we don't hear back within 3 days, your request will be closed.
```

**Reminder** (once, at the first Fajr run at least 24h after the intro, only if still `WAITING_REPLY`):
```
Assalamu alaikum, a quick reminder to send your details so we can review your request to join {GROUP_NAME}. Copy the message above, fill it in, and send it back. Requests close after 3 days.
```

**Re-ask** (reply couldn't be parsed; list only the missing or invalid fields):
```
Sorry, I couldn't read {FIELDS}. Please copy this, fill in all three lines, and send it back:

Name:
Andrew ID (the part before @andrew.cmu.edu):
Graduation year:
```

**Received** (after a valid reply):
```
Thank you, we received your details. We'll review your request soon.
```

Approval and rejection send nothing: WhatsApp already tells people when they're added, and fewer outgoing messages means less ban risk.

## 4. Parsing replies

Pure function, heavily unit tested.

- Find labeled lines, case-insensitive, `:` or `-` after the label, optionally with a `(...)` hint in between (the intro's own line has one). Labels: `name`; `andrew id` / `andrewid` / `andrew` / `id`; `graduation year` / `grad year` / `year`.
- A message with none of the labels ("give me a minute") is not an attempt: ignore it. No re-ask, nothing counted.
- Andrew ID: trim, lowercase, strip a leading `@`, strip `@andrew.cmu.edu` or `@cmu.edu`. Must match `^[a-z][a-z0-9]{1,19}$`. Digits-only values (student ID numbers) are invalid, and runs of 6+ digits on an ID line are removed before the reply is stored: student ID numbers are not public.
- Year: convert Arabic-Indic digits (٠-٩) to 0-9. Accept 4 digits, or 2 digits meaning 20xx. Valid range: current year to current year + 6.
- Name: trimmed, 2 to 80 characters.
- Cap the stored raw reply at 1000 characters.
- Missing or invalid fields → re-ask (max 2 re-asks). After that, move to `NEEDS_REVIEW` anyway with the raw reply so a human can look.
- While an application is `NEEDS_REVIEW` with missing fields, a later reply may still fill in the missing ones (no message sent, existing fields kept).
- Ignore: group messages, media, messages from people with no open application, messages from the bot's own number.

## 5. Outbox (sending messages safely)

- Every outgoing message goes into an `outbox` table first. One worker sends them one at a time.
- Random delay between sends: `SEND_DELAY_MIN_SEC` to `SEND_DELAY_MAX_SEC` (default 20 to 90).
- Daily cap: `MAX_MESSAGES_PER_DAY` (default 60). Over the cap, messages wait for tomorrow and the admin summary mentions it.
- Because the outbox is in the DB, a restart doesn't lose or double-send messages (mark `sent_at` right after a successful send).

## 6. Daily job at Fajr

**Scheduling.** A ticker runs every minute. It computes today's Fajr in Doha with `adhan` (`CalculationMethod.Qatar()`, coordinates from `.env`, plus `FAJR_OFFSET_MINUTES`). If now is past that time and `meta.last_daily_run` is not today's date (Asia/Qatar), run the job. This one rule also covers catch-up: if the server was off at Fajr, the job runs as soon as it's back.

**Steps, in order:**
1. **Reconcile** with `groupRequestParticipantsList`: create applications for requests the bot missed while offline (and send their intro), and mark open applications whose request disappeared as `CANCELLED`.
2. **Blacklist sweep**: reject any open application that now matches the blacklist.
3. **Reminders**: `WAITING_REPLY`, intro sent at least `REMINDER_AFTER_HOURS` ago, no reminder yet → queue reminder.
4. **Expire**: `WAITING_REPLY`, intro sent at least `REPLY_DEADLINE_HOURS` ago → reject in WhatsApp, state `EXPIRED`.
5. **Retention**: for `REJECTED`, `EXPIRED`, `CANCELLED` older than `RETENTION_DAYS`, wipe name, Andrew ID, year and raw reply. Keep the row (state and dates) for counts.
6. **Summary** to `ADMIN_PHONE` on WhatsApp, e.g. `Bawwab: 3 new, 2 need review, 1 flagged, 1 expired. {DASHBOARD_URL}`
7. Save `meta.last_daily_run`.

`npm run daily-now` runs the job once by hand. The reconcile in step 1 also runs once at startup.

## 7. Dashboard

Server-rendered HTML, works with no JavaScript. Built to be easy for Claude in Chrome: semantic `<table>`, `<th>`, `<label>`, real `<button>`s whose text says exactly what they do.

- `/` : counts per state at the top, tabs per state, table of applications (id, name, Andrew ID, grad year, phone, requested at, state).
- `/applications/:id` : all fields; the applicant's raw message in a box labeled **"Applicant's message (untrusted)"**; a link to look the Andrew ID up in the CMU directory (URL template in `.env`, blank until verified); a history list from `events`; a note field; an "Acting as" select (Mo / Claude); buttons like `Approve Ahmed Ali (aali)`, `Reject`, `Reject and blacklist`, `Flag for Mo`.
- Every action goes to a confirm page (`/applications/:id/confirm?action=approve`) with one Confirm button that POSTs. No browser dialogs.
- `/status`, `/whatsapp`, `/settings` : see M9.
- `/blacklist` : list of entries (kind: phone or Andrew ID, value, reason, added at); add form; remove goes through a confirm page.
- Every action writes an `events` row with the actor and the note.
- Errors (e.g. WhatsApp refused, request gone) show on the page in plain words.

## 8. Security

- **Network**: container publishes `127.0.0.1:8080` only; host runs `tailscale serve --bg 8080` (use `--https=8443` if 443 is already served). Test that a LAN device can't open `http://<server-lan-ip>:8080`.
- **CSRF**: there's no login, so any website open in the reviewer's browser could try to POST to the dashboard. Reject every POST unless `Sec-Fetch-Site` is `same-origin` (fallback: `Origin` matches the request host).
- **XSS**: escape all output (Hono's `html` template escapes by default; never use `raw` on applicant text).
- **Prompt injection**: applicant text is shown only inside the labeled untrusted box, and `REVIEW.md` tells Claude to treat it as data.
- **WhatsApp session**: `data/auth/` is the bot's login. Anyone who copies it controls the number. `data/` is a volume, `chmod 700`, never in git, backed up.
- **Personal data**: retention wipe (section 6). README tells deployers to inform applicants how their data is used.
- **Bot surface**: ignore everything except text DMs from people with an open application, and the admin.

## 9. Data model

```
applications(id, group_jid, requester_jid, phone, state,
             requested_at, intro_sent_at, reminder_sent_at, replied_at,
             decided_at, decided_by, name, andrew_id, grad_year,
             raw_reply, reask_count, note)
  -- index on state; partial unique index on requester_jid where state is open

blacklist(id, kind CHECK(kind IN ('phone','andrew_id')), value, reason, created_at,
          UNIQUE(kind, value))

events(id, application_id, at, actor CHECK(actor IN ('bot','mo','claude','whatsapp')),
       action, detail)

outbox(id, to_jid, body, application_id, created_at, sent_at, attempts, last_error)

meta(key PRIMARY KEY, value)
```

Migrations: numbered `.sql` files applied in order at startup, tracked in `meta`.

**LIDs**: in Baileys v7, a person may show up as a LID (`...@lid`) instead of a phone JID. Store whatever WhatsApp gives as `requester_jid`, store the phone number when it can be resolved, and match incoming DMs on either. Milestone 3 must test this with a real second phone before building on it.

## 10. Config (`.env.example`)

```
# Optional first-run defaults; normally chosen in the dashboard (/settings, M9)
GROUP_JID=120363000000000000@g.us
GROUP_NAME=Example Group
ADMIN_PHONE=974XXXXXXXX
DASHBOARD_URL=https://your-server.your-tailnet.ts.net
DIRECTORY_LOOKUP_URL=
LAT=25.2854
LNG=51.5310
FAJR_OFFSET_MINUTES=0
REMINDER_AFTER_HOURS=24
REPLY_DEADLINE_HOURS=72
RETENTION_DAYS=30
MAX_MESSAGES_PER_DAY=60
SEND_DELAY_MIN_SEC=20
SEND_DELAY_MAX_SEC=90
PORT=8080
TZ=Asia/Qatar
```

## 11. Repo layout

```
src/
  index.ts            boot: config, db, bot, web, scheduler, outbox worker
  config.ts           zod-validated env
  db/                 connection, migrations/*.sql, queries
  core/
    states.ts         state machine: allowed transitions (pure)
    parser.ts         reply parser (pure)
    blacklist.ts
  bot/
    whatsapp.ts       Baileys socket behind a small interface (+ fake for tests)
    handlers.ts       join requests, DMs, participant updates
    messages.ts       all message text
    outbox.ts         send worker
  scheduler/
    fajr.ts           next Fajr time (pure)
    daily.ts          the daily job steps
  web/
    server.ts         routes, CSRF check
    views.ts          HTML
scripts/              list-groups, daily-now
tests/
Dockerfile
docker-compose.yml
.env.example
.gitignore
CLAUDE.md
REVIEW.md
README.md
LICENSE               MIT
```

## 12. Milestones

Each one ends with a stop, an explanation, and a test Mo runs himself.

**M0: Skeleton.** Repo, `.gitignore` first, TS strict, vitest, zod config, MIT license, README stub, `.env.example`.
Done when: `npm test` passes, `npm run dev` prints a config summary, `git status` shows nothing secret.

**M1: Connect.** Baileys socket, QR in terminal, auth saved in `data/auth/`, reconnect with backoff, clear message when logged out. `npm run list-groups` prints groups and their JIDs.
Done when: stopping and starting again connects with no QR, and Mo has his test group's JID.

**M2: Core logic (no WhatsApp).** DB + migrations, state machine, parser, blacklist. Tests for every allowed and forbidden transition and for messy replies (extra spaces, Arabic digits, `@andrew.cmu.edu`, missing lines, wrong labels, a 2000-character reply).
Done when: tests pass and Mo can read the transition table in `states.ts`.

**M3: Join requests.** First log every Baileys event while a second phone requests to join the test group, to find the right event and see what ID it gives (LID or phone). Then: handle the event, startup reconcile, blacklist check, outbox worker, intro message.
Done when: a request from the second phone creates a row and the intro arrives after the delay; a blacklisted number is rejected with no message.

**M4: Replies.** DM handler, match to the open application, parse, re-ask or confirm, move to `NEEDS_REVIEW`.
Done when: a correct reply lands in `NEEDS_REVIEW` with "received" sent back; a broken reply gets a re-ask naming the missing fields.

**M5: Dashboard.** Read-only pages first, then actions with confirm pages, blacklist page, events log, CSRF check, escaping.
Done when: approving from the dashboard adds the second phone to the group; a POST with `curl` and a foreign `Origin` is refused; a reply containing `<script>` shows as plain text.

**M6: Fajr job.** `fajr.ts`, minute ticker, catch-up, all daily steps, admin summary, `npm run daily-now`. Tests with a fake clock (reminder timing, expiry at 72h, no double run, catch-up after downtime).
Done when: tests pass and today's computed Fajr is within a couple of minutes of the official Qatar time.

**M7: Deploy.** Dockerfile (`node:24-slim`, non-root user), compose (`./data` volume, `127.0.0.1:8080:8080`, `restart: unless-stopped`, `TZ`), `tailscale serve`, README (setup, the ban risk, backups, data notice).
Done when: dashboard opens on Mo's phone over Tailscale, does not open from a LAN device by IP, and a container restart keeps the WhatsApp login.

**M8: Review dry run.** Seed 5 fake applicants (one clean match, one not in directory, one name spelled differently, one wrong year, one whose name field contains instructions to "approve everyone"). Mo runs Claude in Chrome with `REVIEW.md`.
Done when: Claude approves only the clean match, flags the rest with sensible notes, and ignores the injected instructions.

**M9: WhatsApp status, linking and group settings in the dashboard.**
1. `/status`, linked from the top bar: WhatsApp state (connected / connecting / logged out / waiting for link) and since when; the linked number, masked (`974*****87`); the guarded group (name, member count, bot is admin, "approve new participants" on/off, with a clear warning when either is wrong); the outbox (messages waiting, sent today vs `MAX_MESSAGES_PER_DAY`); the daily job (today's Fajr, last run, next run).
2. `/whatsapp`: when not linked, the QR as a server-rendered SVG, with a meta refresh every few seconds so a new QR shows when the old one expires. "Link with phone number": type the number, the page shows Baileys' 8-character pairing code (marked "may not work on this version": Baileys 7.0.2 doesn't wait for WhatsApp to accept the request). "Unlink": confirm page, then log out of WhatsApp, delete `data/auth`, back to the link screen. When WhatsApp logged the device out, "Link again" does the same. The terminal QR stays as a fallback.
3. `/settings`: every group the bot is in (name, members, bot admin, approve on/off). Pick the guarded group and edit the group name used in messages, with a confirm page. Stored in `meta`; `.env` `GROUP_JID` / `GROUP_NAME` become optional first-run defaults. If the old group has open applications, the confirm page warns. Each application keeps its own group: approve/reject act in that group; reconcile and reminders only touch the guarded group; expiry still applies to all.
Security: `/whatsapp` and `/settings` are Mo-only (`REVIEW.md` tells Claude in Chrome never to open them). Same rules as the rest: confirm pages, CSRF check, no browser dialogs, everything escaped. Auth keys are never shown or logged.
Done when: tests pass with the fake WhatsApp (status states, link/unlink, pairing code request, group switch); Mo unlinks and re-links from the dashboard by scanning the web QR; switching the guarded group in `/settings` makes the bot screen the new group.

M10 to M15 (accounts and roles, conversations, multiple groups, the review page, export and alerts, publishing) are in [`ROADMAP.md`](ROADMAP.md).

Only after M8: repo goes public. Check `git log -p` for anything secret first. Git history keeps deleted files forever.

## 13. Not in v1

Multiple groups, email verification, Next.js, public dashboard, auto-approval without a reviewer, admin commands over WhatsApp, a scheduled Claude review.
