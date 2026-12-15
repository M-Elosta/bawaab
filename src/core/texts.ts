// Each group's message texts. Pure: no I/O.
// Placeholders: {GROUP_NAME} (the group's name in messages), {FORM} (the form lines)
// and {DEADLINE} (how long they have to reply, like "3 days", from the timing settings).

export interface OptionalText {
  on: boolean;
  text: string;
}

export interface GroupTexts {
  intro: string;
  /** Optional other versions of the intro ("" = not used). One version is picked at random per applicant. */
  intro2: string;
  intro3: string;
  reminder: string;
  received: string;
  /** Sent when someone with an open application in another group asks to join this one. */
  alsoReceived: string;
  approved: OptionalText;
  rejected: OptionalText;
  expired: OptionalText;
}

export const DEFAULT_TEXTS: GroupTexts = {
  intro: `Assalamu alaikum,
Thank you for your interest in joining {GROUP_NAME}.

To confirm you're a CMU student, please copy this message, fill it in, and send it back:

{FORM}

We only use these details to confirm you're a CMU student, and delete them within 30 days of a decision.

If we don't hear back within {DEADLINE}, your request will be closed.`,
  intro2: "",
  intro3: "",
  reminder: `Assalamu alaikum, a quick reminder: please reply with your details so we can review your request to join {GROUP_NAME}:

{FORM}

Requests close {DEADLINE} after they're made.`,
  received: "Thank you, we received your details. We'll review your request soon.",
  alsoReceived: "We've also received your request to join {GROUP_NAME}.",
  approved: { on: false, text: "Your request to join {GROUP_NAME} was approved. Welcome." },
  rejected: { on: false, text: "Your request to join {GROUP_NAME} was not approved." },
  expired: { on: true, text: "Your request to join {GROUP_NAME} was closed because we didn't hear back. You're welcome to request again." },
};

export const TEXT_LABELS: Record<keyof GroupTexts, string> = {
  intro: "Intro (sent when they ask to join)",
  intro2: "Intro, version 2 (optional)",
  intro3: "Intro, version 3 (optional)",
  reminder: "Reminder",
  received: "Received (after they replied)",
  alsoReceived: "Also received (they already have a request open in another group)",
  approved: "Approved",
  rejected: "Rejected",
  expired: "Expired (no reply before the deadline)",
};

export const MAX_TEXT = 2000;

/**
 * The defaults before {DEADLINE} existed. Groups whose stored texts still equal
 * these are moved to the new defaults by migration 006; edited texts are left alone.
 */
export const LEGACY_DEFAULT_TEXTS = {
  intro: DEFAULT_TEXTS.intro.replace("{DEADLINE}", "3 days"),
  reminder:
    "Assalamu alaikum, a quick reminder to send your details so we can review your request to join {GROUP_NAME}. Copy the message above, fill it in, and send it back. Requests close after 3 days.",
} as const;

/** 72 hours -> "3 days", 24 -> "1 day", 36 -> "36 hours". */
export function formatDeadline(hours: number): string {
  if (hours % 24 === 0) {
    const days = hours / 24;
    return `${days} day${days === 1 ? "" : "s"}`;
  }
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

/** Fill in {GROUP_NAME}, {FORM} and {DEADLINE}. */
export function renderText(template: string, values: { groupName: string; form?: string; deadline?: string }): string {
  return template
    .replaceAll("{GROUP_NAME}", values.groupName)
    .replaceAll("{FORM}", values.form ?? "")
    .replaceAll("{DEADLINE}", values.deadline ?? "");
}

export type TextsResult = { ok: true; texts: GroupTexts } | { ok: false; error: string };

/** The intro versions in use: the intro, plus versions 2 and 3 if filled in. */
export function introVersions(texts: Pick<GroupTexts, "intro" | "intro2" | "intro3">): string[] {
  return [texts.intro, texts.intro2, texts.intro3].filter((t) => t.trim() !== "");
}

/** One intro version, picked at random (each equally likely). */
export function pickIntro(texts: Pick<GroupTexts, "intro" | "intro2" | "intro3">, random: () => number = Math.random): string {
  const versions = introVersions(texts);
  return versions[Math.min(versions.length - 1, Math.floor(random() * versions.length))] ?? texts.intro;
}

/** Check texts from the settings form. Every text must be filled in (intro versions 2 and 3 are optional), at most MAX_TEXT characters. */
export function validateTexts(input: {
  intro: string;
  intro2?: string | undefined;
  intro3?: string | undefined;
  reminder: string;
  received: string;
  alsoReceived: string;
  approved: OptionalText;
  rejected: OptionalText;
  expired: OptionalText;
}): TextsResult {
  const clean = (s: string) => s.replace(/\r\n?/g, "\n").trim();
  const texts: GroupTexts = {
    intro: clean(input.intro),
    intro2: clean(input.intro2 ?? ""),
    intro3: clean(input.intro3 ?? ""),
    reminder: clean(input.reminder),
    received: clean(input.received),
    alsoReceived: clean(input.alsoReceived),
    approved: { on: input.approved.on, text: clean(input.approved.text) },
    rejected: { on: input.rejected.on, text: clean(input.rejected.text) },
    expired: { on: input.expired.on, text: clean(input.expired.text) },
  };
  for (const key of Object.keys(TEXT_LABELS) as (keyof GroupTexts)[]) {
    const v = texts[key];
    const text = typeof v === "string" ? v : v.text;
    if (!text && (key === "intro2" || key === "intro3")) continue;
    if (!text) return { ok: false, error: `"${TEXT_LABELS[key]}" can't be empty.` };
    if (Array.from(text).length > MAX_TEXT) return { ok: false, error: `"${TEXT_LABELS[key]}" can be at most ${MAX_TEXT} characters.` };
  }
  if (!texts.intro.includes("{FORM}")) return { ok: false, error: "The intro must contain {FORM}, where the form lines go." };
  for (const key of ["intro2", "intro3"] as const) {
    if (texts[key] && !texts[key].includes("{FORM}")) return { ok: false, error: `"${TEXT_LABELS[key]}" must contain {FORM}, where the form lines go.` };
  }
  return { ok: true, texts };
}

/** Replace texts that still equal the old defaults with the new ones. */
export function upgradeLegacyTexts(texts: GroupTexts): GroupTexts {
  return {
    ...texts,
    intro: texts.intro === LEGACY_DEFAULT_TEXTS.intro ? DEFAULT_TEXTS.intro : texts.intro,
    reminder: texts.reminder === LEGACY_DEFAULT_TEXTS.reminder ? DEFAULT_TEXTS.reminder : texts.reminder,
  };
}

/** Stored JSON back to texts; anything missing falls back to the defaults. */
export function parseStoredTexts(json: string | null | undefined): GroupTexts {
  if (!json) return structuredClone(DEFAULT_TEXTS);
  try {
    const v = JSON.parse(json) as Partial<GroupTexts>;
    const opt = (o: unknown, d: OptionalText): OptionalText =>
      o && typeof o === "object" && typeof (o as OptionalText).text === "string" ? { on: !!(o as OptionalText).on, text: (o as OptionalText).text } : { ...d };
    const str = (s: unknown, d: string) => (typeof s === "string" && s.trim() ? s : d);
    return {
      intro: str(v.intro, DEFAULT_TEXTS.intro),
      intro2: typeof v.intro2 === "string" ? v.intro2 : "",
      intro3: typeof v.intro3 === "string" ? v.intro3 : "",
      reminder: str(v.reminder, DEFAULT_TEXTS.reminder),
      received: str(v.received, DEFAULT_TEXTS.received),
      alsoReceived: str(v.alsoReceived, DEFAULT_TEXTS.alsoReceived),
      approved: opt(v.approved, DEFAULT_TEXTS.approved),
      rejected: opt(v.rejected, DEFAULT_TEXTS.rejected),
      expired: opt(v.expired, DEFAULT_TEXTS.expired),
    };
  } catch {
    return structuredClone(DEFAULT_TEXTS);
  }
}
