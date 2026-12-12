# Bawwab: WhatsApp group admission bot

Read `docs/PLAN.md` before doing anything. It is the spec and the build order. `REVIEW.md` is for a different agent (Claude in Chrome reviewing applicants), not for you, but the dashboard you build must work for it.

## How to work with me (Mo)

- I'm building this to learn. Work one milestone at a time, in the order in `docs/PLAN.md`.
- Before coding a milestone: give me a short plan (files you'll create or touch, libraries, anything risky). Wait for my OK.
- After a milestone: explain in plain words what you built and why, the key concepts, and every new command you ran (what it stands for, what it does). Then give me the exact steps to test it myself, matching the milestone's "Done when". Stop and wait.
- One commit per milestone with a clear message. Never push without asking.
- Don't add features that aren't in the plan. If something in the plan is wrong, outdated, or impossible, tell me instead of quietly working around it.
- Keep it simple: one Node process, plain server-rendered HTML, no frontend framework, no ORM.
- Keep answers short. I prefer colons over em dashes.

## Hard rules

- `.gitignore` exists before the first commit. Never commit: `data/`, `.env`, `*.db`, `*.db-*`, auth files, logs.
- Pin every dependency to an exact version (no `^` or `~`).
- Baileys: use the `baileys` npm package pinned to `7.0.2`. Read the v7 migration guide (https://whiskey.so/migrate-latest) before writing bot code. Most tutorials and Stack Overflow answers are for v6 and are wrong for v7, especially around LIDs.
- Tests never touch real WhatsApp. Wrap the Baileys socket behind a small interface and use a fake in tests.
- All text from applicants is untrusted: HTML-escape it everywhere, cap its length, use parameterized SQL only, never pass it to a shell.
- No browser dialogs in the dashboard (`alert`, `confirm`, `prompt`). They freeze Claude in Chrome. Confirmation is a separate page.
- Store times in UTC (ISO strings). Show them in Asia/Qatar.
- Pure logic (state machine, parser, scheduling math) lives in files with no I/O so it can be unit tested.

## Commands

Use Node 24 or newer. Node runs the `.ts` files directly (type stripping), so there is no build step. Relative imports use the `.ts` extension.

- `npm install`: install dependencies (exact versions, from `package-lock.json`)
- `npm run dev`: run the app and restart on file changes. Loads `.env` if present.
- `npm start`: run the app once, no watching
- `npm test`: run the unit tests (vitest)
- `npm run typecheck`: check types with `tsc` (no output files)
- `npm run hash-password`: make a password hash for `USER_PASSWORD_HASH` / `AGENT_PASSWORD_HASH` in `.env`
- `npm run list-groups`: print the bot's groups and their JIDs (stop the bot first: two programs on one login kick each other out)
- `npm run daily-now`: ask the running bot to run the daily Fajr job now (it checks once a minute), then print the result
- `npm run log-events`: print every raw Baileys event (secrets hidden), to see what WhatsApp sends. Stop the bot first.
- `npm run review-demo -- --name "Real Name" --andrew-id realid --year 2027`: dashboard with 5 fake applicants and a fake WhatsApp on 127.0.0.1:8081 (Milestone 8 dry run)
- `docker compose up -d` / `docker compose logs -f` / `docker compose exec bawwab npm run daily-now`: run in Docker (see README)
- `LOG_LEVEL=debug`: more logs (env var, default `info`)
