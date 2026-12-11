// Each group's message texts. Pure: no I/O.
// Placeholders: {GROUP_NAME} (the group's name in messages) and {FORM} (the form lines).

export interface OptionalText {
  on: boolean;
  text: string;
}

export interface GroupTexts {
  intro: string;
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

If we don't hear back within 3 days, your request will be closed.`,
  reminder:
    "Assalamu alaikum, a quick reminder to send your details so we can review your request to join {GROUP_NAME}. Copy the message above, fill it in, and send it back. Requests close after 3 days.",
  received: "Thank you, we received your details. We'll review your request soon.",
  alsoReceived: "We've also received your request to join {GROUP_NAME}.",
  approved: { on: false, text: "Your request to join {GROUP_NAME} was approved. Welcome." },
  rejected: { on: false, text: "Your request to join {GROUP_NAME} was not approved." },
  expired: { on: true, text: "Your request to join {GROUP_NAME} was closed because we didn't hear back. You're welcome to request again." },
};

export const TEXT_LABELS: Record<keyof GroupTexts, string> = {
  intro: "Intro (sent when they ask to join)",
  reminder: "Reminder",
  received: "Received (after they replied)",
  alsoReceived: "Also received (they already have a request open in another group)",
  approved: "Approved",
  rejected: "Rejected",
  expired: "Expired (no reply before the deadline)",
};

export const MAX_TEXT = 2000;

/** Fill in {GROUP_NAME} and {FORM}. */
export function renderText(template: string, values: { groupName: string; form?: string }): string {
  return template.replaceAll("{GROUP_NAME}", values.groupName).replaceAll("{FORM}", values.form ?? "");
}

export type TextsResult = { ok: true; texts: GroupTexts } | { ok: false; error: string };

/** Check texts from the settings form. Every text must be filled in, at most MAX_TEXT characters. */
export function validateTexts(input: {
  intro: string;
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
    if (!text) return { ok: false, error: `"${TEXT_LABELS[key]}" can't be empty.` };
    if (Array.from(text).length > MAX_TEXT) return { ok: false, error: `"${TEXT_LABELS[key]}" can be at most ${MAX_TEXT} characters.` };
  }
  if (!texts.intro.includes("{FORM}")) return { ok: false, error: "The intro must contain {FORM}, where the form lines go." };
  return { ok: true, texts };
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
