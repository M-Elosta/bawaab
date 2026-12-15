// Reading and checking import files (for moving to a new server). Pure: no I/O.
// Two kinds: the blacklist (CSV or JSON) and the settings (JSON).
import { isBlacklistKind, normalizeBlacklistValue, type BlacklistKind } from "./blacklist.ts";
import { parseCsv, unprotect } from "./csv.ts";
import { upgradeLegacyForm, validateFormFields, type FormField } from "./form.ts";
import { upgradeLegacyTexts, validateTexts, type GroupTexts } from "./texts.ts";
import { validateTiming, type Timing } from "./timing.ts";

export const SETTINGS_FORMAT = "bawwab-settings";
/** 2: forms have a Name field type. */
export const SETTINGS_VERSION = 2;
export const BLACKLIST_FORMAT = "bawwab-blacklist";
export const BLACKLIST_CSV_HEADER = ["kind", "value", "group_jid", "reason", "added_at"] as const;
const GROUP_JID = /^\d+(-\d+)?@g\.us$/;

export interface ImportedBlacklistEntry {
  kind: BlacklistKind;
  value: string;
  groupJid: string | null;
  reason: string | null;
}

export interface ImportedGroup {
  jid: string;
  enabled: boolean;
  name: string;
  form: FormField[];
  texts: GroupTexts;
}

export interface ImportedSettings {
  groups: ImportedGroup[];
  timing?: Timing | undefined;
  agentMayReject?: boolean | undefined;
}

export type ImportFile =
  | { kind: "blacklist"; entries: ImportedBlacklistEntry[]; skipped: string[] }
  | { kind: "settings"; settings: ImportedSettings; skipped: string[] }
  | { kind: "error"; error: string };

function checkEntry(raw: { kind?: unknown; value?: unknown; groupJid?: unknown; reason?: unknown }, where: string, skipped: string[]): ImportedBlacklistEntry | undefined {
  if (!isBlacklistKind(raw.kind)) {
    skipped.push(`${where}: unknown kind`);
    return undefined;
  }
  const value = typeof raw.value === "string" ? normalizeBlacklistValue(raw.kind, raw.value) : undefined;
  if (!value) {
    skipped.push(`${where}: not a valid ${raw.kind === "phone" ? "phone number" : "Andrew ID"}`);
    return undefined;
  }
  const groupJid = typeof raw.groupJid === "string" && raw.groupJid.trim() ? raw.groupJid.trim() : null;
  if (groupJid && !GROUP_JID.test(groupJid)) {
    skipped.push(`${where}: the group is not a valid group JID`);
    return undefined;
  }
  const reason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim().slice(0, 300) : null;
  return { kind: raw.kind, value, groupJid, reason };
}

function parseBlacklistCsv(text: string): ImportFile {
  const rows = parseCsv(text);
  const header = rows[0]?.map((h) => h.trim().toLowerCase());
  if (!header || header[0] !== "kind" || header[1] !== "value") {
    return { kind: "error", error: `A blacklist CSV must start with the header line: ${BLACKLIST_CSV_HEADER.join(",")}` };
  }
  const col = (name: string) => header.indexOf(name);
  const skipped: string[] = [];
  const entries: ImportedBlacklistEntry[] = [];
  rows.slice(1).forEach((r, i) => {
    const cell = (name: string) => (col(name) >= 0 ? unprotect(r[col(name)] ?? "").trim() : "");
    const e = checkEntry({ kind: cell("kind"), value: cell("value"), groupJid: cell("group_jid"), reason: cell("reason") }, `Line ${i + 2}`, skipped);
    if (e) entries.push(e);
  });
  return { kind: "blacklist", entries, skipped };
}

function parseSettings(v: Record<string, unknown>): ImportFile {
  const skipped: string[] = [];
  const groups: ImportedGroup[] = [];
  const list = Array.isArray(v.groups) ? v.groups : [];
  const legacy = typeof v.version !== "number" || v.version < SETTINGS_VERSION;
  list.forEach((g: unknown, i) => {
    const where = `Group ${i + 1}`;
    if (!g || typeof g !== "object") return void skipped.push(`${where}: not an object`);
    const o = g as Record<string, unknown>;
    if (typeof o.jid !== "string" || !GROUP_JID.test(o.jid)) return void skipped.push(`${where}: not a valid group JID`);
    const name = typeof o.name === "string" ? o.name.trim().slice(0, 100) : "";
    if (!name) return void skipped.push(`${where}: no name`);
    const formRows = Array.isArray(o.form) ? (o.form as { id?: string; label?: string; type?: string }[]) : [];
    const rows = formRows.map((f) => ({ id: f?.id, label: String(f?.label ?? ""), type: String(f?.type ?? "") }));
    // Files from before version 2 used "the first Text field is the name".
    const form = validateFormFields(legacy ? (upgradeLegacyForm(rows as FormField[]) as typeof rows) : rows);
    if (!form.ok) return void skipped.push(`${where}: form fields: ${form.error}`);
    const t = (o.texts ?? {}) as Record<string, unknown>;
    const opt = (x: unknown) => ({ on: !!(x as { on?: unknown })?.on, text: String((x as { text?: unknown })?.text ?? "") });
    const texts = validateTexts({
      intro: String(t.intro ?? ""),
      intro2: String(t.intro2 ?? ""),
      intro3: String(t.intro3 ?? ""),
      openers: Array.isArray(t.openers) ? t.openers.map((o) => String(o)) : undefined,
      reminder: String(t.reminder ?? ""),
      received: String(t.received ?? ""),
      alsoReceived: String(t.alsoReceived ?? ""),
      approved: opt(t.approved),
      rejected: opt(t.rejected),
      expired: opt(t.expired),
    });
    if (!texts.ok) return void skipped.push(`${where}: messages: ${texts.error}`);
    groups.push({ jid: o.jid, enabled: !!o.enabled, name, form: form.fields, texts: legacy ? upgradeLegacyTexts(texts.texts) : texts.texts });
  });
  let timing: Timing | undefined;
  if (v.timing && typeof v.timing === "object") {
    const tm = v.timing as Record<string, { min?: unknown; max?: unknown } | unknown>;
    const flat: Record<string, string> = {};
    for (const k of ["introDelaySec", "quietMin", "gapSec"]) {
      const r = tm[k] as { min?: unknown; max?: unknown } | undefined;
      flat[`${k}_min`] = String(r?.min ?? "");
      flat[`${k}_max`] = String(r?.max ?? "");
    }
    for (const k of ["reminderAfterHours", "reminderCount", "replyDeadlineHours", "maxPerDay"]) flat[k] = String(tm[k] ?? "");
    const r = validateTiming(flat);
    if (r.ok) timing = r.timing;
    else skipped.push(`Timing: ${r.errors.join(" ")}`);
  }
  const agentMayReject = typeof v.agentMayReject === "boolean" ? v.agentMayReject : undefined;
  return { kind: "settings", settings: { groups, timing, agentMayReject }, skipped };
}

/** Read an uploaded file. The kind is worked out from its contents. */
export function parseImportFile(text: string): ImportFile {
  const trimmed = text.replace(/^﻿/, "").trim();
  if (!trimmed) return { kind: "error", error: "The file is empty." };
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let v: unknown;
    try {
      v = JSON.parse(trimmed);
    } catch {
      return { kind: "error", error: "The file looks like JSON but can't be read." };
    }
    if (Array.isArray(v) || (v && typeof v === "object" && (v as { format?: unknown }).format === BLACKLIST_FORMAT)) {
      const list = Array.isArray(v) ? v : ((v as { entries?: unknown }).entries ?? []);
      if (!Array.isArray(list)) return { kind: "error", error: "The blacklist file has no list of entries." };
      const skipped: string[] = [];
      const entries = list
        .map((e: unknown, i) => checkEntry((e ?? {}) as Record<string, unknown>, `Entry ${i + 1}`, skipped))
        .filter((e): e is ImportedBlacklistEntry => !!e);
      return { kind: "blacklist", entries, skipped };
    }
    if (v && typeof v === "object" && (v as { format?: unknown }).format === SETTINGS_FORMAT) return parseSettings(v as Record<string, unknown>);
    return { kind: "error", error: "This JSON file is not a Bawwab blacklist or settings export." };
  }
  return parseBlacklistCsv(trimmed);
}
