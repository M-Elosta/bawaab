// Dashboard logins: passwords, sessions, and the wrong-password slowdown.
//
// There are two logins: the user (owner or admins) and the AI agent. Each has
// one password, stored in .env only as a scrypt hash. scrypt is a deliberately
// slow hash, so a stolen hash is expensive to guess.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Role } from "../core/states.ts";

/** scrypt:N:r:p:salt:hash, with base64url salt and hash. Uses ":" because "$" breaks .env files in Docker Compose. */
export const PASSWORD_HASH_PATTERN = /^scrypt:\d{4,7}:\d{1,2}:\d{1,2}:[A-Za-z0-9_-]{16,}:[A-Za-z0-9_-]{32,}$/;

const KEY_LENGTH = 32;
const MAX_MEMORY = 128 * 1024 * 1024;

export function hashPassword(password: string, cost = { N: 16384, r: 8, p: 1 }): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, KEY_LENGTH, { ...cost, maxmem: MAX_MEMORY });
  return `scrypt:${cost.N}:${cost.r}:${cost.p}:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!PASSWORD_HASH_PATTERN.test(stored)) return false;
  const [, n, r, p, salt, hash] = stored.split(":") as [string, string, string, string, string, string];
  const expected = Buffer.from(hash, "base64url");
  let actual: Buffer;
  try {
    actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: MAX_MEMORY });
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Which role this password belongs to, if any. */
export function roleForPassword(password: string, hashes: { user: string; agent?: string | undefined }): Role | undefined {
  // Check both, always, so the time taken doesn't reveal which one matched.
  const isUser = verifyPassword(password, hashes.user);
  const isAgent = hashes.agent ? verifyPassword(password, hashes.agent) : false;
  if (isUser) return "user";
  if (isAgent) return "agent";
  return undefined;
}

/** A new random session token for the cookie. Only its hash is stored. */
export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Changes whenever a dashboard password hash in .env changes, or the agent login is added or removed. */
export function passwordFingerprint(hashes: { USER_PASSWORD_HASH: string; AGENT_PASSWORD_HASH?: string | undefined }): string {
  return createHash("sha256").update(`${hashes.USER_PASSWORD_HASH}\n${hashes.AGENT_PASSWORD_HASH ?? ""}`).digest("hex");
}

export const SESSION_COOKIE = "bawwab_session";
export const SESSION_DAYS = 7;

/**
 * After `maxFailures` wrong passwords in a row, every login waits `lockMs`.
 * Global, not per address: behind a proxy (tailscale serve, Caddy) every request
 * comes from the same address, and there is only one dashboard to protect.
 */
export class LoginLimiter {
  private failures = 0;
  private lockedUntil = 0;
  private readonly now: () => number;
  private readonly maxFailures: number;
  private readonly lockMs: number;

  constructor(now: () => number = Date.now, maxFailures = 5, lockMs = 60_000) {
    this.now = now;
    this.maxFailures = maxFailures;
    this.lockMs = lockMs;
  }

  /** Milliseconds until logins are allowed again (0 = allowed now). */
  waitMs(): number {
    return Math.max(0, this.lockedUntil - this.now());
  }

  fail(): void {
    this.failures++;
    if (this.failures >= this.maxFailures) {
      this.lockedUntil = this.now() + this.lockMs;
      this.failures = 0;
    }
  }

  succeed(): void {
    this.failures = 0;
  }
}

/** Only allow redirects back to a page on this site ("/applications/3"), never "//evil.example". */
export function safeNext(next: string | undefined): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/";
  return next;
}
