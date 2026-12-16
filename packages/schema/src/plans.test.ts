import { describe, expect, it } from "vitest";
import { COUNTED_ROLES, HISTORY_HOLD_DAYS, HISTORY_NOTICE_DAYS, PLAN_IDS, PLAN_LIMITS, PRICES_AS_OF, countsAsMember, isPlanId } from "./plans.ts";

/** The plans and their limits (M7 PR 1, decision 0088), shared by the API server and the web app. */

const GB = 1024 ** 3;

describe("positive", () => {
  it("has the four plans, in order, each with the limits the M7 plan set", () => {
    expect(PLAN_IDS).toEqual(["free", "starter", "team", "business"]);
    expect(Object.keys(PLAN_LIMITS)).toEqual([...PLAN_IDS]);
    expect(PLAN_IDS.map((id) => [PLAN_LIMITS[id].name, PLAN_LIMITS[id].monthlyCents, PLAN_LIMITS[id].memberCap, PLAN_LIMITS[id].fairUseMembers, PLAN_LIMITS[id].storageBytes / GB, PLAN_LIMITS[id].historyDays, PLAN_LIMITS[id].managedAi])).toEqual([
      ["Free", 0, 3, null, 2, 7, false],
      ["Starter", 3_900, 10, null, 50, 30, true],
      ["Team", 9_900, null, 100, 250, 365, true],
      ["Business", 24_900, null, null, 1024, 365, true],
    ]);
    for (const id of PLAN_IDS) expect(PLAN_LIMITS[id].id).toBe(id);
  });

  it("knows its plans, and counts owners, admins and members but not guests", () => {
    for (const id of PLAN_IDS) expect(isPlanId(id)).toBe(true);
    expect(COUNTED_ROLES.map(countsAsMember)).toEqual([true, true, true]);
    expect(countsAsMember("guest")).toBe(false);
  });
});

describe("negative", () => {
  it("knows no other plan, and counts no other role", () => {
    for (const bad of ["Free", "gold", "", " team", "team ", null, undefined, 3, {}, ["team"]]) expect(isPlanId(bad), String(bad)).toBe(false);
    for (const bad of ["Owner", "", "viewer", null, undefined]) expect(countsAsMember(bad), String(bad)).toBe(false);
  });

  it("can't be changed while running", () => {
    expect(Object.isFrozen(PLAN_LIMITS)).toBe(true);
    expect(() => {
      (PLAN_LIMITS as Record<string, unknown>).gold = {};
    }).toThrow(TypeError);
  });
});

describe("edge cases", () => {
  it("each plan allows at least what the one below it does, for a higher price", () => {
    for (let i = 1; i < PLAN_IDS.length; i++) {
      const lower = PLAN_LIMITS[PLAN_IDS[i - 1]!];
      const higher = PLAN_LIMITS[PLAN_IDS[i]!];
      expect(higher.monthlyCents).toBeGreaterThan(lower.monthlyCents);
      expect(higher.storageBytes).toBeGreaterThan(lower.storageBytes);
      expect(higher.historyDays).toBeGreaterThanOrEqual(lower.historyDays);
      expect(higher.memberCap ?? Infinity).toBeGreaterThan(lower.memberCap ?? 0);
    }
  });

  it("holds history longer than it gives notice, and dates the prices", () => {
    expect(HISTORY_HOLD_DAYS).toBe(90);
    expect(HISTORY_NOTICE_DAYS).toBeGreaterThan(0);
    expect(HISTORY_NOTICE_DAYS).toBeLessThan(HISTORY_HOLD_DAYS);
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${PRICES_AS_OF}T00:00:00Z`).toISOString().slice(0, 10)).toBe(PRICES_AS_OF);
  });
});
