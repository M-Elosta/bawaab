// Blacklist values. Pure: no I/O. The table itself is in db/queries.ts.
import { normalizeAndrewId } from "./parser.ts";

export const BLACKLIST_KINDS = ["phone", "andrew_id"] as const;
export type BlacklistKind = (typeof BLACKLIST_KINDS)[number];

export function isBlacklistKind(value: unknown): value is BlacklistKind {
  return typeof value === "string" && (BLACKLIST_KINDS as readonly string[]).includes(value);
}

/** "+974 1234-5678" or "00974 12345678" -> "97412345678". Undefined if not 8 to 15 digits. */
export function normalizePhone(input: string): string | undefined {
  let digits = input.replace(/[\s()+\-.]/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  return /^\d{8,15}$/.test(digits) ? digits : undefined;
}

export function normalizeBlacklistValue(kind: BlacklistKind, value: string): string | undefined {
  return kind === "phone" ? normalizePhone(value) : normalizeAndrewId(value);
}

export interface BlacklistEntry {
  id: number;
  kind: BlacklistKind;
  value: string;
  reason: string | null;
  createdAt: string;
  /** null = applies to every group. */
  groupJid: string | null;
  /** How many times this entry rejected someone. */
  hits?: number;
  /** When it last did (ISO). */
  lastHitAt?: string | null;
}

/** The first entry matching the phone or the Andrew ID (for this group, or every group), if any. */
export function findMatch(
  entries: readonly BlacklistEntry[],
  who: { phone?: string | null | undefined; andrewId?: string | null | undefined; groupJid?: string | null | undefined },
): BlacklistEntry | undefined {
  return entries.find(
    (e) =>
      (e.groupJid === null || !who.groupJid || e.groupJid === who.groupJid) &&
      ((e.kind === "phone" && !!who.phone && e.value === who.phone) || (e.kind === "andrew_id" && !!who.andrewId && e.value === who.andrewId)),
  );
}
