# Bawwab roadmap: M10 to M15

This continues `docs/PLAN.md` (M0 to M9 are done). Built in order, one milestone at a time.

## Rules for everything below

- Two kinds of people use the dashboard: the **user** (the owner or admins) and the **AI agent** (any browser AI agent that reviews applicants). Nothing people see says "Mo" or "Claude".
- Same as before: plain server-rendered HTML, no client JavaScript, CSRF check, everything escaped, no browser dialogs. Confirm pages for anything that changes WhatsApp or is hard to undo.
- All applicant text is untrusted.
- **Applicants are "Applicant #N" everywhere.** Text an applicant typed (including the name, Andrew ID and year the bot pulled out of their messages) never appears in lists, buttons, page titles, confirm pages, history or the daily summary.
- **On the application page:** trusted system facts first (group, phone, WhatsApp ID, timeline), then the applicant's messages inside the markers, then the fields read from those messages, also inside the markers, each labeled with where its value came from.
- The dashboard must work well on a phone screen, and Arabic text must display right to left (`dir="auto"` on every piece of text people typed).
- Anything editable in the dashboard is stored in the database. `.env` only holds secrets and first-run defaults.
- Data migrations for everything already stored (application #1, old actor values).

## M10: Accounts, roles and the top bar

> Changed in Dec 2026: the passwords and sessions are gone (Tailscale is the lock, as in `docs/PLAN.md`). The AI agent's role now comes from a browser switched to the AI agent view on `/agent-mode`, and the top bar's bot badge links to Status.

1. **Two logins: user and AI agent.** One password each, stored only as hashes in `.env` (`USER_PASSWORD_HASH`, `AGENT_PASSWORD_HASH`), made with `npm run hash-password`. `:` separators in the hash, not `$`.
   - A normal HTML login form, not browser basic auth (its popup blocks browser agents).
   - Sessions stored in the database (only a hash of the token). Cookie: HttpOnly, Secure, SameSite=Strict, 7 days.
   - "Log out" is a small POST button.
   - After 5 wrong passwords, all logins wait a minute.
2. **The actor comes from the login.** No "Acting as" dropdown. Stored actors migrated: `mo` to `user`, `claude` to `agent`. History shows "User" or "AI agent".
3. **Permissions, enforced by the server** (hiding buttons is not enough):
   - AI agent: view applications and status, approve, mark "Needs a human" with a reason, edit applicant fields, add notes.
   - User only: reject, blacklist, send messages to applicants, WhatsApp linking, settings, export and import.
   - Setting "AI agent may reject" (off by default) allows the agent to reject too.
4. **Top bar:** Applications with a red count badge (Needs review + Needs a human, hidden at 0); Blacklist, Status, Settings (user only), the signed-in role, Log out; on the right a status badge that is not a link: green "Bot running", amber "Bot reconnecting", red "Bot offline". The browser tab title shows the count: "(3) Bawwab".

## M11: Conversations, freeform replies, form fields, timing

1. **Save the conversation.** A `messages` table with every text an applicant sends in their private chat while they have an open application, and every message the bot sends them. Never any other chat.
2. **Freeform replies.** No exact format, no re-asks. After the applicant's first message, wait a random quiet period (default 2 to 4 minutes, restarting with each new message), then move them to Needs review and send "received". Later messages still go into the thread.
3. **Form fields.** Settings holds a list of fields (label and type: text, Andrew ID, year), shown in the intro where `{FORM}` appears. The parser reads replies using the current labels; otherwise fields stay empty and the reviewer reads the thread. Andrew ID fields reject digits-only values; runs of 6 or more digits are never stored.
4. **Editable applicant fields** for the user and the agent, each edit logged (without the values in the history). The applicant's own messages are never editable.
5. **Timing settings** (user only), random within each range every time: delay before the intro (20 to 90 s), quiet period (2 to 4 min), gap between outgoing messages (20 to 90 s); reminders (first after 24 h, how many: default 1, max 3); reply deadline (72 h); daily cap (60). Validated.

## M12: Multiple groups

1. Settings lists every group the bot is in, each with an on/off switch. Only enabled groups are screened.
2. Per enabled group: name used in messages, form fields, and all message texts: intro, reminder, received, approved (off by default), rejected (off by default), expired (on by default). Placeholders `{GROUP_NAME}` and `{FORM}`. Default intro gets a privacy line. Default expired text: "Your request to join {GROUP_NAME} was closed because we didn't hear back. You're welcome to request again."
3. Each join request uses its own group's settings; the daily job runs for every enabled group; applications keep their own group.
4. One person, several groups: one reply counts for all their open applications; the second gets "We've also received your request to join {GROUP_NAME}."
5. Blacklist global by default; an entry can be limited to one group.
6. Status shows each enabled group's health. The applications list gets a group column and filter.

## M13: Review page and decisions

1. Application page sections, in this order: trusted facts (group, contact, timeline), checks (directory link and copy field for the ID; warnings for a reused Andrew ID, a phone that applied before, a near blacklist match), the conversation inside the markers, the fields read from it inside the markers with their source, Decide, History (collapsed).
2. User: Approve, Reject (confirm page: "also blacklist", "send the group's rejection message" with the text editable), Message applicant. AI agent: Approve, Needs a human (reason required). No "Flag for Mo", no separate "Reject and blacklist".
3. Tabs: Needs review, Needs a human (with the reason), Waiting for reply, Done (filterable). Search by name, Andrew ID or phone (the results still show only "Applicant #N").
4. Bulk approve from Needs review with one confirm page.
5. Untrusted-text markers: a random 10-character code per page load; applicant text only ever appears between `⟦CODE⟧ start` and `⟦CODE⟧ end`; the header explains it; marker-like text is stripped from applicant text.
6. Note required for the agent, optional for the user.
7. Directory: https://www.cmu.edu/directory-contact. If `DIRECTORY_LOOKUP_URL` has no `{ANDREW_ID}`, link to it as-is next to the copy field.

## M14: Export, import and alerts

1. Export (user only): blacklist as CSV and JSON; settings as JSON; optional decisions CSV without messages, with a personal-data warning.
2. Import: upload, preview (new entries, duplicates skipped), confirm.
3. Alerts: optional ntfy or webhook URL for WhatsApp disconnected over 10 minutes, logged out, a group lost admin or approval, messages failing. Optional instant WhatsApp to the admin when someone reaches Needs review (off by default).
4. Warm-up for a new number: daily cap starts at 20 and rises to the normal cap over 14 days; on by default after a new link.

## M15: Publish and document

1. GitHub Actions: build and publish `ghcr.io/m-elosta/bawaab` for linux/amd64 and linux/arm64; "latest" on main, version tags on releases.
2. README overhaul: published image first; Behind Caddy; "Reviewing with an AI agent"; fresh fake-data screenshots; updated ban risk and privacy.
3. REVIEW.md rewritten in generic "AI agent" wording.
4. Pull request from this branch into main.
