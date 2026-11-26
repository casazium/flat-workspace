import { describe, expect, it } from "vitest";
import { chartUpTo, cheaperFrom, compare, currentCents, dollars, fittedPlan, LIMITS, parseCents, parseInputs, ranges } from "./calculator.ts";
import { PLANS, PRICES_AS_OF } from "./plans.ts";

const plan = (id: string) => PLANS.find((p) => p.id === id)!;

describe("the flat-price calculator", () => {
  describe("positive", () => {
    it("fits each team to the cheapest plan whose member limit covers it", () => {
      expect([1, 3, 4, 10, 11, 100, 101, 500].map((members) => fittedPlan(members).id)).toEqual(["free", "free", "starter", "starter", "team", "team", "business", "business"]);
    });

    it("reproduces the proposal's break-even table at $10 and $20 a seat", () => {
      // proposal-v3, "Where each tier breaks even": Starter 4 / 2, Team 10 / 5, Business 25 / 13.
      expect(["starter", "team", "business"].map((id) => [cheaperFrom(plan(id).monthlyCents, 1_000), cheaperFrom(plan(id).monthlyCents, 2_000)])).toEqual([
        [4, 2],
        [10, 5],
        [25, 13],
      ]);
    });

    it("compares the demo team: 25 members at $20 a seat pay $500 now, $99 on Team", () => {
      expect(compare({ members: 25, guests: 0, seatCents: 2_000 })).toEqual({ plan: plan("team"), currentCents: 50_000, oursCents: 9_900, savingCents: 40_100 });
    });

    it("counts guests who need a paid seat in today's cost but not in ours", () => {
      const agency = compare({ members: 15, guests: 60, seatCents: 1_200 });
      expect(agency.currentCents).toBe(75 * 1_200);
      expect(agency.plan.id).toBe("team");
      expect(agency.oursCents).toBe(9_900);
      expect(currentCents({ members: 15, guests: 0, seatCents: 1_200 })).toBe(18_000);
    });

    it("finds every crossing at $5 a seat: cheaper, dearer, cheaper, dearer, then cheaper for good", () => {
      expect(ranges(0, 500, 120)).toEqual([
        { from: 1, to: 3, verdict: "cheaper" },
        { from: 4, to: 7, verdict: "dearer" },
        { from: 8, to: 10, verdict: "cheaper" },
        { from: 11, to: 19, verdict: "dearer" },
        { from: 20, to: 120, verdict: "cheaper" },
      ]);
    });

    it("reads prices and team sizes as typed in a form or a link", () => {
      expect(parseInputs({ members: "25", guests: "", seat: "20" })).toEqual({ ok: true, inputs: { members: 25, guests: 0, seatCents: 2_000 } });
      expect(parseInputs({ members: " 15 ", guests: "60", seat: "$9.90" })).toEqual({ ok: true, inputs: { members: 15, guests: 60, seatCents: 990 } });
      expect([parseCents("9.9"), parseCents("12"), parseCents("0.05"), parseCents("$ 7.5")]).toEqual([990, 1_200, 5, 750]);
    });

    it("shows money as dollars, with cents only when there are some", () => {
      expect([dollars(9_900), dollars(990), dollars(1_234_505), dollars(-40_100), dollars(0)]).toEqual(["$99", "$9.90", "$12,345.05", "-$401", "$0"]);
    });

    it("dates its proposed prices", () => {
      expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(PLANS.map((p) => p.monthlyCents)).toEqual([0, 3_900, 9_900, 24_900]);
    });
  });

  describe("negative", () => {
    it("refuses a team of no one, part of a person, or more than the calculator allows", () => {
      for (const members of [0, -1, 1.5, Number.NaN]) expect(() => fittedPlan(members), String(members)).toThrow(RangeError);
      for (const members of ["0", "-3", "2.5", "five", "", "501", "1e3"]) {
        const parsed = parseInputs({ members, guests: "0", seat: "10" });
        expect(parsed.ok, members).toBe(false);
        if (!parsed.ok) expect(parsed.errors.members).toMatch(/whole number from 1 to 500/);
      }
    });

    it("refuses prices that aren't amounts, or are negative, too precise or too large", () => {
      for (const seat of ["", "-5", "abc", "9.999", "1,000", "10 USD", "1000.01", "$"]) {
        const parsed = parseInputs({ members: "10", guests: "0", seat });
        expect(parsed.ok, seat).toBe(false);
        if (!parsed.ok) expect(parsed.errors.seatCents).toMatch(/price per seat/);
      }
    });

    it("refuses guests that aren't a whole number in range, and reports every bad input at once", () => {
      const parsed = parseInputs({ members: "0", guests: "5001", seat: "x" });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(Object.keys(parsed.errors).sort()).toEqual(["guests", "members", "seatCents"]);
    });

    it("never calls a plan cheaper when seats cost nothing", () => {
      expect(cheaperFrom(3_900, 0)).toBeNull();
      expect(ranges(0, 0, 12).map((r) => r.verdict)).toEqual(["same", "dearer"]);
    });
  });

  describe("edge cases", () => {
    it("treats an exact division as a tie, not a saving", () => {
      // $33 a seat: 3 seats cost $99, the same as Team; Team is cheaper from 4.
      expect(cheaperFrom(9_900, 3_300)).toBe(4);
      expect(cheaperFrom(3_900, 1_300)).toBe(4);
      expect(cheaperFrom(9_900, 990)).toBe(11);
      expect(ranges(0, 900, 12)).toEqual([
        { from: 1, to: 3, verdict: "cheaper" },
        { from: 4, to: 4, verdict: "dearer" },
        { from: 5, to: 10, verdict: "cheaper" },
        { from: 11, to: 11, verdict: "same" },
        { from: 12, to: 12, verdict: "cheaper" },
      ]);
    });

    it("finds no lasting saving at a very low seat price, and a Business step past 100 members", () => {
      // $2 a seat: Team ($99) is dearer than per-seat until 50 members, Business ($249) until 125.
      expect(ranges(0, 200, 130)).toEqual([
        { from: 1, to: 3, verdict: "cheaper" },
        { from: 4, to: 49, verdict: "dearer" },
        { from: 50, to: 100, verdict: "cheaper" },
        { from: 101, to: 124, verdict: "dearer" },
        { from: 125, to: 130, verdict: "cheaper" },
      ]);
    });

    it("keeps one range when the plan is always cheaper, and handles a single size", () => {
      expect(ranges(0, 2_500, 500)).toEqual([{ from: 1, to: 500, verdict: "cheaper" }]);
      expect(ranges(0, 2_500, 1)).toEqual([{ from: 1, to: 1, verdict: "cheaper" }]);
      expect(ranges(0, 2_500, 0)).toEqual([]);
    });

    it("lets guests turn a dearer plan cheaper: 4 members at $5 with 4 guests", () => {
      expect(compare({ members: 4, guests: 0, seatCents: 500 }).savingCents).toBe(-1_900);
      expect(compare({ members: 4, guests: 4, seatCents: 500 }).savingCents).toBe(100);
    });

    it("sizes the chart to show the Business step, the team, and never more than the limit", () => {
      expect([1, 60, 61, 250, 500].map(chartUpTo)).toEqual([120, 120, 122, 500, 500]);
      expect(LIMITS.maxMembers).toBe(500);
    });

    it("accepts the largest inputs exactly, and one more is refused", () => {
      expect(parseInputs({ members: "500", guests: "5000", seat: "1000" })).toEqual({ ok: true, inputs: { members: 500, guests: 5_000, seatCents: 100_000 } });
      expect(parseInputs({ members: "501", guests: "5000", seat: "1000" }).ok).toBe(false);
      expect(parseInputs({ members: "500", guests: "5001", seat: "1000" }).ok).toBe(false);
      expect(parseInputs({ members: "500", guests: "5000", seat: "1000.01" }).ok).toBe(false);
      expect(compare({ members: 500, guests: 5_000, seatCents: 100_000 }).currentCents).toBe(550_000_000);
    });

    it("reads a missing guests value as none, and missing members or price as errors", () => {
      expect(parseInputs({ members: "3", seat: "8" })).toEqual({ ok: true, inputs: { members: 3, guests: 0, seatCents: 800 } });
      expect(parseInputs({ guests: "2", seat: "8" }).ok).toBe(false);
      expect(parseInputs({ members: "3", guests: null, seat: null }).ok).toBe(false);
    });
  });
});
