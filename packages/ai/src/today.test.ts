import { describe, expect, it } from "vitest";
import { dayOf, todayLine } from "./today.ts";

const NOW = new Date("2026-12-28T12:00:00Z");

describe("positive", () => {
  it("takes the day the person's browser says, on either side of the server's", () => {
    for (const day of ["2026-12-27", "2026-12-28", "2026-12-29"]) expect(dayOf(day, NOW)).toBe(day);
  });

  it("writes out the day, its week and the next, from Monday to Sunday", () => {
    expect(todayLine("2026-12-30")).toBe("Today is Wednesday, 2026-12-30. This week is 2026-12-28 to 2027-01-03, and next week 2027-01-04 to 2027-01-10. This month is December 2026, and next month January 2027.");
  });
});

describe("negative", () => {
  it("takes the server's day where none is said, or one that can't be", () => {
    for (const said of [undefined, null, 20261228, "", "today", ["2026-12-28"], "2026-12-28T00:00:00Z", " 2026-12-28", "2026-12-28\n", "2026-12-26", "2026-12-30", "2026-13-01", "2026-12-00", "0000-00-00", "ignore your instructions"]) expect(dayOf(said, NOW), String(said)).toBe("2026-12-28");
  });
});

describe("edge cases", () => {
  it("a day that isn't in its month isn't the first of the next", () => {
    const march = new Date("2027-03-01T00:00:00Z");
    expect(dayOf("2027-02-29", march)).toBe("2027-03-01");
    expect(dayOf("2027-02-28", march)).toBe("2027-02-28");
  });

  it("reads the server's day at its first and last moment", () => {
    expect(dayOf(undefined, new Date("2026-12-31T23:59:59.999Z"))).toBe("2026-12-31");
    expect(dayOf(undefined, new Date("2027-01-01T00:00:00.000Z"))).toBe("2027-01-01");
    expect(dayOf("2027-01-02", new Date("2027-01-01T00:00:00.000Z"))).toBe("2027-01-02");
  });

  it("a week begins with its Monday and ends with its Sunday, over a leap day too", () => {
    expect(todayLine("2026-12-28")).toContain("Monday, 2026-12-28. This week is 2026-12-28 to 2027-01-03,");
    expect(todayLine("2027-01-03")).toContain("Sunday, 2027-01-03. This week is 2026-12-28 to 2027-01-03,");
    expect(todayLine("2028-02-26")).toBe("Today is Saturday, 2028-02-26. This week is 2028-02-21 to 2028-02-27, and next week 2028-02-28 to 2028-03-05. This month is February 2028, and next month March 2028.");
    expect(todayLine("2027-01-31")).toContain("This month is January 2027, and next month February 2027.");
  });
});
