// Warnings shown on the review page. Pure: no I/O.
// They never contain applicant text: only applicant numbers, states and plain words.
import type { BlacklistEntry } from "./blacklist.ts";
import { STATE_LABELS, type State } from "./states.ts";

export interface OtherApplication {
  id: number;
  state: State;
}

/** Edit distance (insertions, deletions, substitutions), for short strings. */
export function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

/** Blacklist entries that nearly (but not exactly) match: a close Andrew ID, or the same last 8 phone digits. */
export function nearBlacklist(entries: readonly BlacklistEntry[], who: { phone: string | null; andrewId: string | null }): BlacklistEntry[] {
  return entries.filter((e) => {
    if (e.kind === "andrew_id" && who.andrewId && e.value !== who.andrewId) {
      const d = editDistance(e.value, who.andrewId);
      return d > 0 && d <= (Math.min(e.value.length, who.andrewId.length) >= 5 ? 2 : 1);
    }
    if (e.kind === "phone" && who.phone && e.value !== who.phone) return e.value.slice(-8) === who.phone.slice(-8);
    return false;
  });
}

function list(apps: readonly OtherApplication[]): string {
  return apps.map((a) => `Applicant #${a.id} (${STATE_LABELS[a.state].toLowerCase()})`).join(", ");
}

/** Plain-words warnings for the reviewer. */
export function reviewWarnings(input: {
  sameAndrewId: readonly OtherApplication[];
  samePhone: readonly OtherApplication[];
  nearBlacklisted: readonly BlacklistEntry[];
}): string[] {
  const out: string[] = [];
  const approved = input.sameAndrewId.filter((a) => a.state === "APPROVED");
  const others = input.sameAndrewId.filter((a) => a.state !== "APPROVED");
  if (approved.length) out.push(`The same Andrew ID belongs to an approved member: ${list(approved)}.`);
  if (others.length) out.push(`The same Andrew ID was used by another applicant: ${list(others)}.`);
  if (input.samePhone.length) out.push(`This phone number applied before: ${list(input.samePhone)}.`);
  for (const e of input.nearBlacklisted) {
    out.push(e.kind === "phone" ? "This phone number is very close to a blacklisted one. Check the Blacklist." : "The Andrew ID is very close to a blacklisted one. Check the Blacklist.");
  }
  return out;
}
