# Bawwab (بوّاب)

A self-hosted bot that screens people who ask to join a WhatsApp group. When someone requests to join, the bot messages them privately and collects their name, Andrew ID and graduation year. A reviewer then approves or rejects them from a small web dashboard.

**Status:** early development, not usable yet. The full spec and build order are in [`docs/PLAN.md`](docs/PLAN.md).

## Requirements

- Node.js 24 or newer

## Quick start (development)

```bash
npm install
cp .env.example .env   # then fill in your values
npm test
npm run dev
```

## Warning

This uses [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial WhatsApp library. WhatsApp can ban numbers that use it. Use a dedicated number, not your personal one.

## License

MIT, see [`LICENSE`](LICENSE).
