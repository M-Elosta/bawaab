// Small helpers for applicant text, and the default-form reader. Pure: no I/O.
//
// Expected reply (copied from the intro message):
//   Name: Ahmed Ali
//   Andrew ID: aali
//   Graduation year: 2027
//
// All applicant text is untrusted. This file only extracts and validates.
import { DEFAULT_FORM, readForm, redactNumbers } from "./form.ts";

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
  /** The message, cleaned, with long digit runs removed. This is what may be stored. */
  redacted: string;
}

export const MAX_RAW_REPLY = 1000;
/** We never look past this much text, however long the message is. */
const MAX_PARSE_INPUT = 5000;
export const YEARS_AHEAD = 6;

const ANDREW_ID = /^[a-z][a-z0-9]{1,19}$/;

// Invisible characters phones like to insert (direction marks, zero-width spaces, BOM)
// and control characters other than newline and tab.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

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

/** " @AAli@andrew.cmu.edu " -> "aali" (any email address is cut to the part before the @). Undefined if not a valid ID. */
export function normalizeAndrewId(input: string): string | undefined {
  let id = cleanText(input).trim().toLowerCase();
  id = id.replace(/^@/, "");
  id = id.replace(/@[a-z0-9-]+(\.[a-z0-9-]+)+$/, "");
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

/**
 * Read the default three-field form from one message. A thin wrapper over
 * readForm (core/form.ts), kept for the parser tests.
 */
export function parseReply(text: string, currentYear: number): ParsedReply {
  const reading = readForm(text, DEFAULT_FORM, currentYear);
  const result: ParsedReply = {
    problems: [],
    labeled: reading.labeled.map((id) => ID_TO_FIELD[id]).filter((f): f is Field => !!f),
    redacted: redactNumbers(cleanText(text.slice(0, MAX_PARSE_INPUT))),
  };
  const name = reading.answers.name;
  const andrewId = reading.answers.andrew_id;
  const gradYear = reading.answers.grad_year;
  if (typeof name === "string") result.name = name;
  if (typeof andrewId === "string") result.andrewId = andrewId;
  if (typeof gradYear === "number") result.gradYear = gradYear;
  result.problems = FIELDS.filter((f) => result[f] === undefined);
  return result;
}

const ID_TO_FIELD: Record<string, Field> = { name: "name", andrew_id: "andrewId", grad_year: "gradYear" };
