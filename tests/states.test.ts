import { describe, expect, it } from "vitest";
import { availableActions, canTransition, DASHBOARD_ACTIONS, isFinal, isOpen, STATES, type State } from "../src/core/states.ts";

// Written out by hand on purpose: if TRANSITIONS changes, this test makes you look.
const ALLOWED: [State, State][] = [
  ["WAITING_REPLY", "NEEDS_REVIEW"],
  ["WAITING_REPLY", "EXPIRED"],
  ["WAITING_REPLY", "REJECTED"],
  ["WAITING_REPLY", "APPROVED"],
  ["WAITING_REPLY", "CANCELLED"],
  ["NEEDS_REVIEW", "APPROVED"],
  ["NEEDS_REVIEW", "REJECTED"],
  ["NEEDS_REVIEW", "FLAGGED"],
  ["NEEDS_REVIEW", "CANCELLED"],
  ["FLAGGED", "APPROVED"],
  ["FLAGGED", "REJECTED"],
  ["FLAGGED", "CANCELLED"],
];

const isAllowed = (from: State, to: State) => ALLOWED.some(([f, t]) => f === from && t === to);

describe("state machine", () => {
  for (const from of STATES) {
    for (const to of STATES) {
      const expected = isAllowed(from, to);
      it(`${from} -> ${to} is ${expected ? "allowed" : "forbidden"}`, () => {
        expect(canTransition(from, to)).toBe(expected);
      });
    }
  }

  it("has exactly three open states and four final states", () => {
    expect(STATES.filter(isOpen)).toEqual(["WAITING_REPLY", "NEEDS_REVIEW", "FLAGGED"]);
    expect(STATES.filter(isFinal)).toEqual(["APPROVED", "REJECTED", "EXPIRED", "CANCELLED"]);
  });

  it("only offers dashboard buttons that the state machine allows", () => {
    for (const [, action] of Object.entries(DASHBOARD_ACTIONS)) {
      for (const from of action.from) expect(canTransition(from, action.to)).toBe(true);
    }
  });

  it("offers the right buttons per state", () => {
    expect(availableActions("WAITING_REPLY")).toEqual(["reject", "reject_blacklist"]);
    expect(availableActions("NEEDS_REVIEW")).toEqual(["approve", "reject", "reject_blacklist", "flag"]);
    expect(availableActions("FLAGGED")).toEqual(["approve", "reject", "reject_blacklist"]);
    expect(availableActions("APPROVED")).toEqual([]);
  });
});
