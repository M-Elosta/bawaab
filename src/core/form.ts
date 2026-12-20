// The form applicants fill in, and reading their replies. Pure: no I/O.
//
// The user chooses the fields in Settings: each has a label and a type.
// The intro shows them where {FORM} appears ("Name:", "Andrew ID:", ...).
// Replies don't have to follow the form: if they do, the fields fill in by
// themselves; if not, they stay empty and the reviewer reads the conversation.
import { cleanText, normalizeAndrewId, parseYear, westernDigits } from "./parser.ts";

export const FIELD_TYPES = ["name", "text", "andrew_id", "year"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  name: "Name",
  text: "Text",
  andrew_id: "ID",
  year: "Graduation year",
};

/** One line per type, shown on the form settings page: what each type checks. */
export const FIELD_TYPE_HELP: Record<FieldType, string> = {
  name: "Name: their name, 2 to 200 characters. Shown to reviewers and used for search.",
  text: "Text: accepts anything, 2 to 200 characters.",
  andrew_id:
    "ID: a username-style ID (a student ID, member ID or the part of an email before the @): letters and digits, starting with a letter. An email address is cut to the part before the @. Long numbers are refused, so private ID numbers aren't stored. Used for the duplicate warning, the blacklist and the copy box on the applicant page.",
  year: "Graduation year: reads 2028, 28 or ٢٠٢٨, and rejects impossible years (only this year up to 6 years ahead).",
};

/** Types a form can have at most one of: the bot uses their value for search, checks and the blacklist. */
export const SINGLE_TYPES: readonly FieldType[] = ["name", "andrew_id", "year"];

export interface FormField {
  /** Stable id, kept when the label changes. Lowercase letters, digits, "_". */
  id: string;
  label: string;
  type: FieldType;
}

export const DEFAULT_FORM: readonly FormField[] = [
  { id: "name", label: "Name", type: "name" },
  { id: "andrew_id", label: "ID (the part of your email before the @)", type: "andrew_id" },
  { id: "grad_year", label: "Graduation year", type: "year" },
];

export const MAX_FIELDS = 10;
export const MAX_LABEL = 80;
export const MAX_TEXT_ANSWER = 200;
/** Each stored applicant message is capped at this many characters. */
export const MAX_MESSAGE = 1000;

export function isFieldType(v: unknown): v is FieldType {
  return typeof v === "string" && (FIELD_TYPES as readonly string[]).includes(v);
}

export function isFieldId(v: unknown): v is string {
  return typeof v === "string" && /^[a-z0-9_]{1,40}$/.test(v);
}

/** "Name:\nID (the part of your email before the @):\nGraduation year:" */
export function renderForm(fields: readonly FormField[]): string {
  return fields.map((f) => `${f.label}:`).join("\n");
}

/**
 * Student ID numbers are not public. Any run of 6 or more digits (Arabic-Indic
 * digits included) is removed from applicant text before it is stored.
 * A digit run glued to letters (an Andrew ID like "a123456") is left alone.
 */
export function redactNumbers(text: string): string {
  return westernDigits(text).replace(/(?<![A-Za-z0-9])\d{6,}(?![A-Za-z0-9])/g, "[number removed]");
}

/** Clean, redact and cap one applicant message for storing. */
export function storableMessage(text: string): string {
  return Array.from(redactNumbers(cleanText(text))).slice(0, MAX_MESSAGE).join("");
}

export type Answer = string | number;

/** Check and normalize one answer for its field type. Undefined if invalid. */
export function normalizeAnswer(type: FieldType, value: string, currentYear: number): Answer | undefined {
  const v = cleanText(value).replace(/\s+/g, " ").trim();
  if (!v) return undefined;
  if (type === "andrew_id") return normalizeAndrewId(v);
  if (type === "year") return parseYear(v, currentYear);
  const length = Array.from(v).length;
  return length >= 2 && length <= MAX_TEXT_ANSWER && !v.includes("[number removed]") ? v : undefined;
}

/** A year typed by a reviewer: any 4-digit year from 2000 to 2100. */
export function normalizeEditedAnswer(type: FieldType, value: string, currentYear: number): Answer | undefined {
  if (type === "year") {
    const digits = westernDigits(value).trim();
    return /^\d{4}$/.test(digits) && Number(digits) >= 2000 && Number(digits) <= 2100 ? Number(digits) : undefined;
  }
  return normalizeAnswer(type, value, currentYear);
}

// Extra words accepted as labels, per type, besides the configured label itself.
const TYPE_ALIASES: Record<FieldType, string[]> = {
  name: ["name", "full name"],
  text: [],
  andrew_id: ["andrew id", "andrewid", "andrew", "member id", "student id", "user id", "username", "id"],
  year: ["graduation year", "grad year", "grad. year", "year"],
};

function labelPattern(label: string): string {
  // Drop a "(hint)" from the label, escape regex characters, allow flexible spaces.
  const core = label.replace(/\([^)]*\)/g, "").trim().toLowerCase();
  return core
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s_-]*");
}

interface LabelMatcher {
  regex: RegExp;
  /** Index of the capture group -> field id. */
  groups: string[];
}

function buildMatcher(fields: readonly FormField[]): LabelMatcher | undefined {
  const entries: { pattern: string; id: string }[] = [];
  const firstOfType = new Map<FieldType, string>();
  for (const f of fields) if (!firstOfType.has(f.type)) firstOfType.set(f.type, f.id);
  for (const f of fields) {
    const p = labelPattern(f.label);
    if (p) entries.push({ pattern: p, id: f.id });
  }
  for (const [type, id] of firstOfType) {
    for (const alias of TYPE_ALIASES[type]) entries.push({ pattern: labelPattern(alias), id });
  }
  if (entries.length === 0) return undefined;
  // Longest labels first so "andrew id" wins over "andrew" and "id".
  entries.sort((a, b) => b.pattern.length - a.pattern.length);
  const regex = new RegExp(
    `^[\\s*_~•·-]*(?:${entries.map((e) => `(${e.pattern})`).join("|")})\\s*(?:\\([^)\\n]*\\))?[\\s*_~]*[:\\-–—：](.*)$`,
    "i",
  );
  return { regex, groups: entries.map((e) => e.id) };
}

function stripFormatting(value: string): string {
  return value.trim().replace(/^[*_~]+|[*_~]+$/g, "").trim();
}

export interface FormReading {
  /** Valid answers found, by field id. */
  answers: Record<string, Answer>;
  /** Field ids whose label appeared at all (even with an empty or invalid value). */
  labeled: string[];
}

/** Read labeled lines ("Andrew ID: aali") from one message. */
export function readForm(text: string, fields: readonly FormField[], currentYear: number): FormReading {
  const matcher = buildMatcher(fields);
  const reading: FormReading = { answers: {}, labeled: [] };
  if (!matcher) return reading;
  const byId = new Map(fields.map((f) => [f.id, f]));
  const lines = cleanText(westernDigits(text.slice(0, 5000))).split("\n");
  const seen = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const m = matcher.regex.exec(lines[i] ?? "");
    if (!m) continue;
    const groupIndex = matcher.groups.findIndex((_, g) => m[g + 1] !== undefined);
    const id = matcher.groups[groupIndex];
    const field = id ? byId.get(id) : undefined;
    if (!field) continue;
    if (!reading.labeled.includes(field.id)) reading.labeled.push(field.id);
    let value = stripFormatting(m[matcher.groups.length + 1] ?? "");
    if (value === "") {
      const next = lines[i + 1];
      if (next !== undefined && next.trim() !== "" && !matcher.regex.test(next)) value = stripFormatting(next);
    }
    if (seen.has(field.id) || value === "") continue; // first value wins within one message
    seen.add(field.id);
    const answer = normalizeAnswer(field.type, value, currentYear);
    if (answer !== undefined) reading.answers[field.id] = answer;
  }
  return reading;
}

/** Read several messages in order; a later valid answer replaces an earlier one. */
export function readConversation(texts: readonly string[], fields: readonly FormField[], currentYear: number): Record<string, Answer> {
  const answers: Record<string, Answer> = {};
  for (const t of texts) Object.assign(answers, readForm(t, fields, currentYear).answers);
  return answers;
}

/**
 * The three values the rest of the bot uses (blacklist, duplicate checks, search):
 * the Name field, the Andrew ID field and the year field (a form has at most one of each).
 */
export function primaryValues(
  answers: Record<string, Answer>,
  fields: readonly FormField[],
): { name: string | null; andrewId: string | null; gradYear: number | null } {
  const first = (type: FieldType) => fields.find((f) => f.type === type);
  const val = (f: FormField | undefined) => (f ? answers[f.id] : undefined);
  const name = val(first("name"));
  const andrewId = val(first("andrew_id"));
  const gradYear = val(first("year"));
  return {
    name: typeof name === "string" ? name : null,
    andrewId: typeof andrewId === "string" ? andrewId : null,
    gradYear: typeof gradYear === "number" ? gradYear : null,
  };
}

export type FormFieldsResult = { ok: true; fields: FormField[] } | { ok: false; error: string };

/** Check a list of fields from the settings page. */
export function validateFormFields(input: { id?: string | undefined; label: string; type: string }[]): FormFieldsResult {
  const fields: FormField[] = [];
  const usedIds = new Set<string>();
  const usedLabels = new Set<string>();
  for (const raw of input) {
    const label = cleanText(raw.label).replace(/\s+/g, " ").trim();
    if (!label) continue;
    if (Array.from(label).length > MAX_LABEL) return { ok: false, error: `Labels can be at most ${MAX_LABEL} characters.` };
    if (/[:\n]/.test(label)) return { ok: false, error: "Labels can't contain \":\"." };
    if (!isFieldType(raw.type)) return { ok: false, error: "Choose a type for every field." };
    const key = labelPattern(label);
    if (!key) return { ok: false, error: `The label "${label}" needs some letters outside brackets.` };
    if (usedLabels.has(key)) return { ok: false, error: `Two fields have the same label "${label}".` };
    usedLabels.add(key);
    let id = raw.id && isFieldId(raw.id) && !usedIds.has(raw.id) ? raw.id : undefined;
    if (!id) {
      const words = label.replace(/\([^)]*\)/g, "").toLowerCase();
      const base = (words.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "field").slice(0, 30);
      id = base;
      for (let n = 2; usedIds.has(id); n++) id = `${base}_${n}`;
    }
    usedIds.add(id);
    fields.push({ id, label, type: raw.type });
  }
  if (fields.length === 0) return { ok: false, error: "Keep at least one field." };
  for (const type of SINGLE_TYPES) {
    if (fields.filter((f) => f.type === type).length > 1) return { ok: false, error: `A form can have only one ${FIELD_TYPE_LABELS[type]} field.` };
  }
  if (fields.length > MAX_FIELDS) return { ok: false, error: `At most ${MAX_FIELDS} fields.` };
  return { ok: true, fields };
}

/**
 * Forms saved before the Name type existed used "the first Text field is the name".
 * Make that field a Name field, so nothing changes for them. Used by the database
 * migration and when importing an older settings file.
 */
export function upgradeLegacyForm(fields: readonly FormField[]): FormField[] {
  const out = fields.map((f) => ({ ...f }));
  if (out.some((f) => f.type === "name")) return out;
  const firstText = out.find((f) => f.type === "text");
  if (firstText) firstText.type = "name";
  return out;
}
