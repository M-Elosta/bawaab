// The files that make the dashboard installable as a phone app: the web app
// manifest and the Bawwab logo in the sizes phones ask for. They hold nothing
// private, so they are served without signing in (phones fetch them without the
// session cookie). Read once at startup; nothing here comes from a request.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "static");

export interface StaticFile {
  type: string;
  body: Uint8Array<ArrayBuffer>;
}

/** Served path -> file in src/web/static. */
const FILES: Record<string, { file: string; type: string }> = {
  "/manifest.webmanifest": { file: "manifest.webmanifest", type: "application/manifest+json; charset=utf-8" },
  "/icons/icon.svg": { file: "icon.svg", type: "image/svg+xml" },
  "/icons/icon-192.png": { file: "icon-192.png", type: "image/png" },
  "/icons/icon-512.png": { file: "icon-512.png", type: "image/png" },
  "/icons/icon-maskable-512.png": { file: "icon-maskable-512.png", type: "image/png" },
  "/icons/favicon-32.png": { file: "favicon-32.png", type: "image/png" },
  "/icons/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  // iPhones also look for these two at the top level, with or without a link to them.
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/apple-touch-icon-precomposed.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/favicon.ico": { file: "favicon-32.png", type: "image/png" },
};

export const STATIC_FILES: ReadonlyMap<string, StaticFile> = new Map(
  Object.entries(FILES).map(([path, f]) => [path, { type: f.type, body: Uint8Array.from(readFileSync(join(DIR, f.file))) }]),
);

export function isStaticPath(path: string): boolean {
  return STATIC_FILES.has(path);
}
