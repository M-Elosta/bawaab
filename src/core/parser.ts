// Reads an applicant's reply. Pure: no I/O.
//
// Expected reply (copied from the intro message):
//   Name: Ahmed Ali
//   Andrew ID: aali
//   Graduation year: 2027
//
// All applicant text is untrusted. This file only extracts and validates.

export type Field = "name" | "andrewId" | "gradYear";
export const FIELDS: readonly Field[] = ["name", "andrewId", "gradYear"];

export interface ParsedReply {
  name?: string;
  andrewId?: string;
  gradYear?: number;
  /** Fields that were missing or invalid, in FIELDS order. */
  problems: Field[];
  /** Fields whose label appeared at all. Empty = not an attempt at the form (chit-chat). */
  labeled: Field[];
  /** The message, cleaned, with long digit runs on ID lines removed. This is what may be stored. */
  redacted: string;
}

export const MAX_RAW_REPLY = 1000;
/** We never look past this much text, however long the message is. */
const MAX_PARSE_INPUT = 5000;
export const MAX_REASKS = 2;
export const YEARS_AHEAD = 6;

const ANDREW_ID = /^[a-z][a-z0-9]{1,19}$/;

// Invisible characters phones like to insert (direction marks, zero-width spaces, BOM)
// and control characters other than newline and tab.
const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function cleanText(text: string): string {
  return text.replace(INVISIBLE, "").replace(/\r\n?/g, "\n");
}

/** Keep at most MAX_RAW_REPLY characters of the original reply for storing. */
export function capRawReply(text: string): string {
  return Array.from(text).slice(0, MAX_RAW_REPLY).join("");
}

/** Arabic-Indic (٠-٩) and Persian (۰-۹) digits to 0-9. */
export function westernDigits(text: string): string {
  return text
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0));
}

/** " @AAli@andrew.cmu.edu " -> "aali". Undefined if not a valid Andrew ID. */
export function normalizeAndrewId(input: string): string | undefined {
  let id = cleanText(input).trim().toLowerCase();
  id = id.replace(/^@/, "");
  id = id.replace(/@(andrew\.)?cmu\.edu$/, "");
  return ANDREW_ID.test(id) ? id : undefined;
}

/** "2027", "27", "٢٠٢٧" -> 2027 if within [currentYear, currentYear + 6]. */
export function parseYear(input: string, currentYear: number): number | undefined {
  const digits = /\d+/.exec(westernDigits(cleanText(input)))?.[0];
  if (!digits) return undefined;
  let year: number;
  if (digits.length === 4) year = Number(digits);
  else if (digits.length === 2) year = 2000 + Number(digits);
  else return undefined;
  return year >= currentYear && year <= currentYear + YEARS_AHEAD ? year : undefined;
}

export function normalizeName(input: string): string | undefined {
  const name = cleanText(input).replace(/\s+/g, " ").trim();
  const length = Array.from(name).length;
  return length >= 2 && length <= 80 ? name : undefined;
}

// A labeled line: optional bullet or WhatsApp formatting (* _ ~), the label,
// an optional "(...)" hint like the one in the intro, then ":" or "-" (or a dash
// or full-width colon that phones produce), then the value.
// Longer labels come first so "andrew id" wins over "andrew" and "id".
const LABELED_LINE =
  /^[\s*_~•·-]*(graduation\s*year|grad\.?\s*year|year|andrew[\s_-]*id|andrew|id|name)\s*(?:\([^)\n]*\))?[\s*_~]*[:\-–—：](.*)$/i;

/** Student ID numbers are not public: never keep long digit runs from an ID line. */
const ID_NUMBER = /\d{6,}/g;
export const NUMBER_REMOVED = "[number removed]";

function fieldForLabel(label: string): Field {
  const l = label.toLowerCase();
  if (l.includes("year")) return "gradYear";
  if (l.startsWith("andrew") || l === "id") return "andrewId";
  return "name";
}

function stripFormatting(value: string): string {
  return value.trim().replace(/^[*_~]+|[*_~]+$/g, "").trim();
}

export function parseReply(text: string, currentYear: number): ParsedReply {
  const lines = cleanText(westernDigits(text.slice(0, MAX_PARSE_INPUT))).split("\n");
  const out = [...lines];
  const raw: Partial<Record<Field, string>> = {};
  const labeled = new Set<Field>();

  for (let i = 0; i < lines.length; i++) {
    const match = LABELED_LINE.exec(lines[i] ?? "");
    if (!match) continue;
    const field = fieldForLabel(match[1] ?? "");
    labeled.add(field);
    let value = stripFormatting(match[2] ?? "");
    let valueLine = i;
    // "Name:" with the value on the next line.
    if (value === "") {
      const next = lines[i + 1];
      if (next !== undefined && next.trim() !== "" && !LABELED_LINE.test(next)) {
        value = stripFormatting(next);
        valueLine = i + 1;
      }
    }
    if (field === "andrewId") out[valueLine] = (out[valueLine] ?? "").replace(ID_NUMBER, NUMBER_REMOVED);
    if (value !== "" && raw[field] === undefined) raw[field] = value; // first one wins
  }

  const result: ParsedReply = { problems: [], labeled: FIELDS.filter((f) => labeled.has(f)), redacted: out.join("\n") };
  const name = raw.name !== undefined ? normalizeName(raw.name) : undefined;
  const andrewId = raw.andrewId !== undefined ? normalizeAndrewId(raw.andrewId) : undefined;
  const gradYear = raw.gradYear !== undefined ? parseYear(raw.gradYear, currentYear) : undefined;
  if (name !== undefined) result.name = name;
  if (andrewId !== undefined) result.andrewId = andrewId;
  if (gradYear !== undefined) result.gradYear = gradYear;
  result.problems = FIELDS.filter((f) => result[f] === undefined);
  return result;
}

const FIELD_WORDS: Record<Field, string> = {
  name: "name",
  andrewId: "Andrew ID",
  gradYear: "graduation year",
};

/** ["andrewId", "gradYear"] -> "your Andrew ID and graduation year". */
export function describeFields(fields: readonly Field[]): string {
  const words = fields.map((f) => FIELD_WORDS[f]);
  if (words.length <= 1) return `your ${words[0] ?? "details"}`;
  return `your ${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}
