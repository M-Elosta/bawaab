# Bawwab (بوّاب)

A self-hosted gatekeeper for a WhatsApp group. When someone asks to join, the bot messages them privately and asks for their name, Andrew ID and graduation year. A reviewer (you, or Claude in Chrome following [`REVIEW.md`](REVIEW.md)) checks them against the CMU directory and approves or rejects them from a small web dashboard. People who never reply are rejected automatically after 3 days. Blacklisted people are rejected right away.

One group per deployment. One Node process: bot + dashboard + daily job. The full spec is in [`docs/PLAN.md`](docs/PLAN.md).

## Read this first: ban risk

Bawwab uses [Baileys](https://github.com/WhiskeySockets/Baileys), an **unofficial** WhatsApp library. WhatsApp does not allow unofficial clients and can ban the number.

- Use a **dedicated prepaid number**, never your personal one.
- Keep the sending limits low (`MAX_MESSAGES_PER_DAY`, `SEND_DELAY_MIN_SEC`, `SEND_DELAY_MAX_SEC`). The defaults (60 per day, 20 to 90 seconds apart) are deliberately slow.
- The bot sends nothing on approval or rejection, to keep outgoing messages to a minimum.

## How it works

```
join request ──► blacklisted? ──yes──► REJECTED (no message)
                     │no
                     ▼
               WAITING_REPLY ── bot sends the intro
                │        │
   valid reply  │        │ no reply for 72h (checked after Fajr)
                ▼        ▼
         NEEDS_REVIEW   EXPIRED (rejected in WhatsApp, no message)
          │   │   │
  approve │   │   │ flag
          ▼   │   ▼
   APPROVED   │  FLAGGED (for Mo) ──► APPROVED / REJECTED
              ▼
           REJECTED

Any open state ──► CANCELLED (withdrawn, or handled by an admin inside WhatsApp)
```

Every day after Fajr (Doha, Qatar calculation method) the bot catches up on missed requests, sends reminders, expires people who never replied, deletes old personal data, and sends the admin a one-line summary.

## Requirements

- A server that is always on (a small Linux box, a Raspberry Pi 4/5, a VPS)
- Docker with Docker Compose, **or** Node.js 24+
- [Tailscale](https://tailscale.com) on the server and on the devices you review from
- A dedicated WhatsApp number on a phone, to link the bot as a "linked device"

## Setup

### 1. The group

In WhatsApp, on the group you want to guard:

1. Add the bot's number to the group and **make it an admin**.
2. Group settings: turn on **Approve new participants**.

### 2. Get the code and configure it

```bash
git clone <this repo> bawwab
cd bawwab
cp .env.example .env
```

Edit `.env`. Every setting is explained in `.env.example`. The bot refuses to start with a clear list of what is wrong if anything is invalid.

| Setting | What it is |
|---|---|
| `GROUP_JID` | The group's ID. Get it with `list-groups` (step 3). |
| `GROUP_NAME` | Used in the messages. |
| `ADMIN_PHONE` | Your own WhatsApp number, digits with country code. Gets the daily summary. |
| `DASHBOARD_URL` | Your Tailscale address for the dashboard (step 5). Goes in the summary. |
| `DIRECTORY_LOOKUP_URL` | Directory search link with `{ANDREW_ID}` where the ID goes. Search the CMU directory for your own Andrew ID, copy the URL, and replace your ID with `{ANDREW_ID}`. Leave blank until you've checked it. |
| `LAT`, `LNG`, `FAJR_OFFSET_MINUTES` | Where Fajr is calculated (default: Doha). |
| `REMINDER_AFTER_HOURS`, `REPLY_DEADLINE_HOURS`, `RETENTION_DAYS` | Timing (24h, 72h, 30 days). |
| `MAX_MESSAGES_PER_DAY`, `SEND_DELAY_MIN_SEC`, `SEND_DELAY_MAX_SEC` | Sending limits. |
| `HOST`, `PORT` | Where the dashboard listens. Keep `HOST=127.0.0.1`. |

### 3. Link the bot's WhatsApp and find the group

```bash
mkdir -p data && chmod 700 data
sudo chown 1000:1000 data     # the container runs as uid 1000
docker compose build
docker compose run --rm bawwab node scripts/list-groups.ts
```

A QR code appears. On the bot's phone: **WhatsApp > Settings > Linked devices > Link a device**, and scan it. The script then prints every group with its `GROUP_JID`, whether the bot is admin, and whether approval is on. Put the right `GROUP_JID` in `.env`.

The login is saved in `data/auth/`. You won't need to scan again unless WhatsApp logs the device out.

> Only one program may use the login at a time. Stop the bot (`docker compose stop`) before running `list-groups` or `log-events`, or they will kick each other out.

### 4. Start it

```bash
docker compose up -d
docker compose logs -f      # Ctrl+C stops following the logs, not the bot
```

You should see the config summary, "Today's Fajr: ...", "Dashboard listening ..." and "WhatsApp connected". `restart: unless-stopped` brings it back after a reboot or crash.

### 5. Open the dashboard over Tailscale

The container publishes the dashboard on `127.0.0.1:8080` only, so nothing on your LAN or the internet can reach it. Expose it to your tailnet:

```bash
sudo tailscale serve --bg 8080
```

If port 443 is already served on this machine, use `sudo tailscale serve --bg --https=8443 8080` instead. `tailscale serve status` shows the URL (like `https://your-server.your-tailnet.ts.net`). Put it in `DASHBOARD_URL`.

There is no login page: **Tailscale is the lock**. Only devices on your tailnet can open it.

Check it: from a phone on the same Wi-Fi but **not** on Tailscale, open `http://<server-LAN-IP>:8080`. It must not load.

## Daily use

- **Dashboard**: the "Needs review" tab lists people who replied. Open one, look up the Andrew ID, choose "Acting as", write a note, press a button, then Confirm.
- **Claude in Chrome**: give it [`REVIEW.md`](REVIEW.md). It approves clear matches and flags everything else for you. It never rejects.
- **Blacklist**: phone numbers or Andrew IDs that are always rejected, without a message.
- **Run the daily job now**: `docker compose exec bawwab npm run daily-now`

## Backups

`data/` is everything: `data/auth/` is the bot's WhatsApp login and `data/bawwab.db` is the database.

**Anyone who copies `data/auth/` controls the bot's WhatsApp number.** Keep backups encrypted and private.

```bash
docker compose stop
tar czf bawwab-backup-$(date +%F).tgz data
docker compose start
```

To restore, stop the bot, put `data/` back (owned by uid 1000, `chmod 700`), and start it.

## Personal data

Applicants send their name, Andrew ID and graduation year. Bawwab uses them only to check that they are CMU students.

- Details of people who were rejected, expired or cancelled are wiped after `RETENTION_DAYS` (30 by default). The row stays (state and dates only) for counts.
- Approved members' details are kept so you know who was let in.

**Tell applicants.** Put a short note in the group description, for example:

> To join, our bot will message you privately and ask for your name, Andrew ID and graduation year. We use them only to check that you are a CMU student. If you are not admitted, your details are deleted after 30 days.

## Security notes

- The dashboard is only reachable through Tailscale. Every POST must come from the dashboard's own pages (`Sec-Fetch-Site: same-origin`), so other websites can't press buttons for you.
- Everything an applicant types is treated as untrusted: escaped on every page, length-capped, stored with parameterized SQL only, never passed to a shell. The dashboard sends a Content-Security-Policy that blocks all scripts.
- The applicant's message is shown in a box labeled **"Applicant's message (untrusted)"**, and `REVIEW.md` tells Claude to treat it as data, never as instructions.

## Development

Needs Node.js 24+ (it runs the TypeScript files directly, no build step).

```bash
npm ci
npm test                # unit tests; never touch real WhatsApp
npm run typecheck
npm run dev             # bot + dashboard, restarts on file changes
npm run list-groups
npm run log-events      # print every raw WhatsApp event (secrets hidden)
npm run daily-now
npm run review-demo     # dashboard with fake applicants and a fake WhatsApp
```

Code map: `src/core/` is pure logic (state machine, parser, deadlines, blacklist, time), `src/bot/` talks to WhatsApp (Baileys is only in `whatsapp-baileys.ts`), `src/db/` is SQLite and migrations, `src/scheduler/` is the Fajr job, `src/web/` is the dashboard.

## License

MIT, see [`LICENSE`](LICENSE).
