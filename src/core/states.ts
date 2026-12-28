// The application state machine. Pure: no I/O.
//
// Every application is in exactly one state. This file is the single source
// of truth for which state changes are allowed.

export const STATES = [
  "WAITING_REPLY", // bot sent the intro, waiting for the applicant's details
  "NEEDS_REVIEW", // applicant replied, a reviewer must check them
  "NEEDS_HUMAN", // the AI agent wants a person to decide
  "APPROVED", // let into the group
  "REJECTED", // refused (by a reviewer, or blacklisted)
  "EXPIRED", // never replied within the deadline, refused automatically
  "CANCELLED", // request withdrawn, or handled by an admin inside WhatsApp
] as const;

export type State = (typeof STATES)[number];

/** States where the WhatsApp request is still waiting for a decision. At most one per person. */
export const OPEN_STATES = ["WAITING_REPLY", "NEEDS_REVIEW", "NEEDS_HUMAN"] as const satisfies readonly State[];

/** States an application can be created in. REJECTED = blacklisted at request time. */
export const INITIAL_STATES = ["WAITING_REPLY", "REJECTED"] as const satisfies readonly State[];

// ┌───────────────┬──────────────────────────────────────────────────────────┐
// │ From          │ Allowed next states                                      │
// ├───────────────┼──────────────────────────────────────────────────────────┤
// │ WAITING_REPLY │ NEEDS_REVIEW  valid reply (or still messy after 2 re-asks)│
// │               │ EXPIRED       no reply by the deadline (daily job)        │
// │               │ REJECTED      blacklisted ID, sweep, or reviewer   │
// │               │ APPROVED      an admin approved them inside WhatsApp      │
// │               │ CANCELLED     withdrew, or request gone                   │
// │ NEEDS_REVIEW  │ APPROVED, REJECTED, NEEDS_HUMAN, CANCELLED                │
// │ NEEDS_HUMAN   │ APPROVED, REJECTED, CANCELLED                             │
// │ APPROVED      │ (final)                                                   │
// │ REJECTED      │ (final)                                                   │
// │ EXPIRED       │ (final)                                                   │
// │ CANCELLED     │ (final)                                                   │
// └───────────────┴──────────────────────────────────────────────────────────┘
export const TRANSITIONS: Readonly<Record<State, readonly State[]>> = {
  WAITING_REPLY: ["NEEDS_REVIEW", "EXPIRED", "REJECTED", "APPROVED", "CANCELLED"],
  NEEDS_REVIEW: ["APPROVED", "REJECTED", "NEEDS_HUMAN", "CANCELLED"],
  NEEDS_HUMAN: ["APPROVED", "REJECTED", "CANCELLED"],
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
  NEEDS_HUMAN: "Needs a human",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  EXPIRED: "Timed out",
  CANCELLED: "Cancelled",
};

// Who did something. Stored in events.actor and applications.decided_by.
// user = the owner or an admin: anyone who opens the dashboard (there is no sign-in).
// agent = a browser AI agent, in a browser switched to the AI agent view.
export const ACTORS = ["bot", "user", "agent", "whatsapp"] as const;
export type Actor = (typeof ACTORS)[number];

export function isActor(value: unknown): value is Actor {
  return typeof value === "string" && (ACTORS as readonly string[]).includes(value);
}

/** Who uses the dashboard: the user, or a browser in the AI agent view. */
export const ROLES = ["user", "agent"] as const;
export type Role = (typeof ROLES)[number];

export const ACTOR_LABELS: Readonly<Record<Actor, string>> = {
  bot: "Bot",
  user: "User",
  agent: "AI agent",
  whatsapp: "WhatsApp",
};

// Buttons on the dashboard. Each one is a state change that must be in TRANSITIONS,
// and lists who may use it. The server enforces this, not just the page.
export const DASHBOARD_ACTIONS = {
  // From "Waiting for reply" too (user only): someone you know, whose messages the bot missed.
  approve: { from: ["WAITING_REPLY", "NEEDS_REVIEW", "NEEDS_HUMAN"], to: "APPROVED", roles: ["user", "agent"] },
  // Reject's confirm page can also blacklist and send the group's rejection message (user only).
  reject: { from: ["WAITING_REPLY", "NEEDS_REVIEW", "NEEDS_HUMAN"], to: "REJECTED", roles: ["user"] },
  needs_human: { from: ["NEEDS_REVIEW"], to: "NEEDS_HUMAN", roles: ["agent", "user"] },
} as const satisfies Record<string, { from: readonly State[]; to: State; roles: readonly Role[] }>;

export type DashboardAction = keyof typeof DASHBOARD_ACTIONS;

export function isDashboardAction(value: unknown): value is DashboardAction {
  return typeof value === "string" && Object.hasOwn(DASHBOARD_ACTIONS, value);
}

/** What a role may do. `agentMayReject` is the "AI agent may reject" setting. */
export interface Permissions {
  agentMayReject: boolean;
}

export function roleMay(role: Role, action: DashboardAction, perms: Permissions): boolean {
  if (role === "agent" && action === "reject" && perms.agentMayReject) return true;
  return (DASHBOARD_ACTIONS[action].roles as readonly Role[]).includes(role);
}

/**
 * Actions only the user may take from these states, whatever the role list says:
 * approving someone who hasn't answered the form is the user's call, not the agent's.
 */
const USER_ONLY_FROM: Partial<Record<DashboardAction, readonly State[]>> = { approve: ["WAITING_REPLY"] };

/** May this role take this action on an application in this state? */
export function mayActOn(role: Role, state: State, action: DashboardAction, perms: Permissions): boolean {
  if (role !== "user" && USER_ONLY_FROM[action]?.includes(state)) return false;
  return roleMay(role, action, perms);
}

/** Actions available for this state (and, if given, this role). */
export function availableActions(state: State, role?: Role, perms: Permissions = { agentMayReject: false }): DashboardAction[] {
  return (Object.keys(DASHBOARD_ACTIONS) as DashboardAction[]).filter(
    (a) => (DASHBOARD_ACTIONS[a].from as readonly State[]).includes(state) && (!role || mayActOn(role, state, a, perms)),
  );
}
