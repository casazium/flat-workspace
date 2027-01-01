import { describe, expect, it } from "vitest";
import { ToolError } from "../agent/tools.ts";
import { FIRST_YEAR, holidaysOf, holidayIn, LAST_YEAR, nthWeekday, publicHolidays } from "./holidays.ts";

/** The public holidays of the United States, by the rules (decision 0208). */
const on = (year: number) => holidaysOf(year).map((h) => `${h.date} ${h.name}`);

describe("positive", () => {
  it("gives 2027's, in order, with the working days for those on a weekend", () => {
    expect(on(2027)).toEqual([
      "2027-01-01 New Year's Day",
      "2027-01-18 Martin Luther King Jr. Day",
      "2027-02-15 Presidents' Day",
      "2027-05-31 Memorial Day",
      "2027-06-18 Juneteenth (observed)",
      "2027-06-19 Juneteenth",
      "2027-07-04 Independence Day",
      "2027-07-05 Independence Day (observed)",
      "2027-09-06 Labor Day",
      "2027-10-11 Columbus Day",
      "2027-11-11 Veterans Day",
      "2027-11-25 Thanksgiving",
      "2027-12-24 Christmas Day (observed)",
      "2027-12-25 Christmas Day",
      "2027-12-31 New Year's Day (observed)",
    ]);
  });

  it("gives 2024's and 2026's as they were", () => {
    expect(on(2024)).toEqual(["2024-01-01 New Year's Day", "2024-01-15 Martin Luther King Jr. Day", "2024-02-19 Presidents' Day", "2024-05-27 Memorial Day", "2024-06-19 Juneteenth", "2024-07-04 Independence Day", "2024-09-02 Labor Day", "2024-10-14 Columbus Day", "2024-11-11 Veterans Day", "2024-11-28 Thanksgiving", "2024-12-25 Christmas Day"]);
    expect(on(2026)).toContain("2026-07-03 Independence Day (observed)");
  });

  it("knows them by other names", () => {
    for (const name of ["MLK Day", "Martin Luther King, Jr. Day", "New Year’s Day", "Observed New Year's Day", "Presidents Day", "President's Day", "Washington's Birthday", "4th of July", "Fourth of July", "Juneteenth", "Labour Day", "Indigenous Peoples' Day", "Veterans' Day", "Thanksgiving Day", "Christmas", "Christmas Day (observed)"]) expect(holidayIn(name), name).not.toBeNull();
    expect([holidayIn("4th of July"), holidayIn("Christmas (observed)")]).toEqual(["Independence Day", "Christmas Day"]);
  });

  it("lists a year's with their weekdays, this year's when none is given", () => {
    const list = publicHolidays({}, "2027-03-01") as { year: number; holidays: unknown[] };
    expect(list.year).toBe(2027);
    expect(list.holidays[1]).toEqual({ date: "2027-01-18", name: "Martin Luther King Jr. Day", weekday: "Monday" });
    expect(publicHolidays({ year: "2028" }, "2027-03-01")).toMatchObject({ year: 2028 });
  });
});

describe("negative", () => {
  it("doesn't take other words for a holiday", () => {
    for (const words of ["", "Team lunch", "Christmas party", "New Year's Day brunch", "Memorial Day sale ends", "MLK Day parade at 10", "Observed"]) expect(holidayIn(words), words).toBeNull();
  });

  it("refuses a year it doesn't know", () => {
    for (const year of [FIRST_YEAR - 1, LAST_YEAR + 1, 2027.5, "next", Number.NaN, {}]) expect(() => publicHolidays({ year }, "2027-01-01")).toThrow(ToolError);
  });
});

describe("edge cases", () => {
  it("has no fifth weekday where a month has four, and finds the last of either", () => {
    expect([nthWeekday(2027, 1, 5, 1), nthWeekday(2027, 1, -1, 1), nthWeekday(2027, 4, -1, 1), nthWeekday(2027, 4, 5, 1), nthWeekday(2027, 4, 1, 6)]).toEqual([null, 22, 31, 31, 1]);
  });

  it("has Juneteenth from 2021 on, and holidays in the first and last years", () => {
    expect(on(2020).some((h) => h.includes("Juneteenth"))).toBe(false);
    expect(on(2021)).toContain("2021-06-18 Juneteenth (observed)");
    for (const year of [FIRST_YEAR, LAST_YEAR, "", null]) expect(publicHolidays({ year }, "2027-01-01")).toMatchObject({ country: "US" });
  });

  it("is on the right weekday in every year", () => {
    for (let year = FIRST_YEAR; year <= LAST_YEAR; year++) {
      const days = new Map(holidaysOf(year).map((h) => [h.name, new Date(h.date).getUTCDay()]));
      for (const name of ["Martin Luther King Jr. Day", "Presidents' Day", "Memorial Day", "Labor Day", "Columbus Day"]) expect(days.get(name)).toBe(1);
      expect(days.get("Thanksgiving")).toBe(4);
      for (const [name, day] of days) if (name.endsWith("(observed)")) expect([1, 5]).toContain(day);
    }
  });
});
