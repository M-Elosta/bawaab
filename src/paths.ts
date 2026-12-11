// Where runtime data lives. Everything in data/ is private: the WhatsApp login
// (data/auth/) and the database. data/ is in .gitignore and is a Docker volume.
import { chmodSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

export const DATA_DIR = resolve(process.env.DATA_DIR ?? "data");
export const AUTH_DIR = resolve(DATA_DIR, "auth");
export const DB_PATH = resolve(DATA_DIR, "bawwab.db");

// Create data/ and data/auth/ readable only by the current user (chmod 700).
export function ensureDataDirs(): void {
  for (const dir of [DATA_DIR, AUTH_DIR]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}
