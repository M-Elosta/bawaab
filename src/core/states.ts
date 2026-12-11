// The application state machine. Pure: no I/O.
//
// Every application is in exactly one state. This file is the single source
// of truth for which state changes are allowed.

export const STATES = [
  "WAITING_REPLY", // bot sent the intro, waiting for the applicant's details
  "NEEDS_REVIEW", // applicant replied, a reviewer must check them
  "FLAGGED", // reviewer wants Mo to decide
  "APPROVED", // let into the group
  "REJECTED", // refused (by a reviewer, or blacklisted)
  "EXPIRED", // never replied within the deadline, refused automatically
  "CANCELLED", // request withdrawn, or handled by an admin inside WhatsApp
] as const;

export type State = (typeof STATES)[number];

/** States where the WhatsApp request is still waiting for a decision. At most one per person. */
export const OPEN_STATES = ["WAITING_REPLY", "NEEDS_REVIEW", "FLAGGED"] as const satisfies readonly State[];

/** States an application can be created in. REJECTED = blacklisted at request time. */
export const INITIAL_STATES = ["WAITING_REPLY", "REJECTED"] as const satisfies readonly State[];

// ┌───────────────┬──────────────────────────────────────────────────────────┐
// │ From          │ Allowed next states                                      │
// ├───────────────┼──────────────────────────────────────────────────────────┤
// │ WAITING_REPLY │ NEEDS_REVIEW  valid reply (or still messy after 2 re-asks)│
// │               │ EXPIRED       no reply by the deadline (daily job)        │
// │               │ REJECTED      blacklisted Andrew ID, sweep, or reviewer   │
// │               │ APPROVED      an admin approved them inside WhatsApp      │
// │               │ CANCELLED     withdrew, or request gone                   │
// │ NEEDS_REVIEW  │ APPROVED, REJECTED, FLAGGED, CANCELLED                    │
// │ FLAGGED       │ APPROVED, REJECTED, CANCELLED                             │
// │ APPROVED      │ (final)                                                   │
// │ REJECTED      │ (final)                                                   │
// │ EXPIRED       │ (final)                                                   │
// │ CANCELLED     │ (final)                                                   │
// └───────────────┴──────────────────────────────────────────────────────────┘
export const TRANSITIONS: Readonly<Record<State, readonly State[]>> = {
  WAITING_REPLY: ["NEEDS_REVIEW", "EXPIRED", "REJECTED", "APPROVED", "CANCELLED"],
  NEEDS_REVIEW: ["APPROVED", "REJECTED", "FLAGGED", "CANCELLED"],
  FLAGGED: ["APPROVED", "REJECTED", "CANCELLED"],
  APPROVED: [],
  REJECTED: [],
  EXPIRED: [],
  CANCELLED: [],
};

export function canTransition(from: State, to: State): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isOpen(state: State): boolean {
  return (OPEN_STATES as readonly State[]).includes(state);
}

export function isFinal(state: State): boolean {
  return TRANSITIONS[state].length === 0;
}

export function isState(value: unknown): value is State {
  return typeof value === "string" && (STATES as readonly string[]).includes(value);
}

export const STATE_LABELS: Readonly<Record<State, string>> = {
  WAITING_REPLY: "Waiting for reply",
  NEEDS_REVIEW: "Needs review",
  FLAGGED: "Flagged",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  EXPIRED: "Expired",
  CANCELLED: "Cancelled",
};

// Who did something. Stored in events.actor and applications.decided_by.
export const ACTORS = ["bot", "mo", "claude", "whatsapp"] as const;
export type Actor = (typeof ACTORS)[number];

export function isActor(value: unknown): value is Actor {
  return typeof value === "string" && (ACTORS as readonly string[]).includes(value);
}

// Buttons on the dashboard. Each one is a state change that must be in TRANSITIONS.
export const DASHBOARD_ACTIONS = {
  approve: { from: ["NEEDS_REVIEW", "FLAGGED"], to: "APPROVED" },
  reject: { from: ["WAITING_REPLY", "NEEDS_REVIEW", "FLAGGED"], to: "REJECTED" },
  reject_blacklist: { from: ["WAITING_REPLY", "NEEDS_REVIEW", "FLAGGED"], to: "REJECTED" },
  flag: { from: ["NEEDS_REVIEW"], to: "FLAGGED" },
} as const satisfies Record<string, { from: readonly State[]; to: State }>;

export type DashboardAction = keyof typeof DASHBOARD_ACTIONS;

export function isDashboardAction(value: unknown): value is DashboardAction {
  return typeof value === "string" && Object.hasOwn(DASHBOARD_ACTIONS, value);
}

export function availableActions(state: State): DashboardAction[] {
  return (Object.keys(DASHBOARD_ACTIONS) as DashboardAction[]).filter((a) =>
    (DASHBOARD_ACTIONS[a].from as readonly State[]).includes(state),
  );
}
