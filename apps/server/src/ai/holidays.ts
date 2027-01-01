import { ToolError } from "../agent/tools.ts";
import { DAYS, lengthOf, weekdayOf } from "./calendar.ts";

/**
 * The public holidays of the United States, worked out from the rules in 5 U.S.C. 6103 (decision 0208). Models put
 * them on the wrong dates, and they are few and seldom change.
 */

export type Holiday = { /** YYYY-MM-DD. */ readonly date: string; readonly name: string };
export const HOLIDAY_COUNTRIES = ["US"] as const;
/** Before 1986 there were others, on other days; and a law may change those far ahead. */
export const FIRST_YEAR = 1986;
export const LAST_YEAR = 2100;

const iso = (at: number): string => new Date(at).toISOString().slice(0, 10);
/** The nth such weekday of a month, or the last one for -1; null where there is no such day. */
export function nthWeekday(year: number, month: number, nth: number, weekday: number): number | null {
  const first = 1 + ((weekday - weekdayOf(year, month, 1) + 7) % 7);
  const last = first + 7 * Math.floor((lengthOf(year, month) - first) / 7);
  const day = nth === -1 ? last : first + 7 * (nth - 1);
  return day > last ? null : day;
}

/** By rule: a day of a month, or the nth weekday of one. */
const RULES: ReadonlyArray<{ name: string; month: number; day?: number; nth?: number; weekday?: number; from?: number; /** Other names, in small letters without marks. */ also: RegExp }> = [
  { name: "New Year's Day", month: 0, day: 1, also: /^new years?(?: day)?$/ },
  { name: "Martin Luther King Jr. Day", month: 0, nth: 3, weekday: 1, also: /^(?:(?:birthday of )?(?:dr )?martin luther king(?: jr| junior)?|mlk)(?: day)?$/ },
  { name: "Presidents' Day", month: 1, nth: 3, weekday: 1, also: /^(?:presidents? day|(?:george )?washingtons birthday)$/ },
  { name: "Memorial Day", month: 4, nth: -1, weekday: 1, also: /^memorial day$/ },
  { name: "Juneteenth", month: 5, day: 19, from: 2021, also: /^juneteenth(?: national independence day)?$/ },
  { name: "Independence Day", month: 6, day: 4, also: /^(?:independence day|(?:the )?(?:fourth|4th) of july|july 4th)$/ },
  { name: "Labor Day", month: 8, nth: 1, weekday: 1, also: /^labou?r day$/ },
  { name: "Columbus Day", month: 9, nth: 2, weekday: 1, also: /^(?:columbus|indigenous peoples?)(?: day)?(?: (?:and )?(?:columbus|indigenous peoples?) day)?$/ },
  { name: "Veterans Day", month: 10, day: 11, also: /^veterans day$/ },
  { name: "Thanksgiving", month: 10, nth: 4, weekday: 4, also: /^thanksgiving(?: day)?$/ },
  { name: "Christmas Day", month: 11, day: 25, also: /^(?:christmas|xmas)(?: day)?$/ },
];

/** A year's holidays in order, with the working day that stands for one on a weekend: a Friday before, or a Monday after. */
export function holidaysOf(year: number): Holiday[] {
  const found: Holiday[] = [];
  // The next year's New Year's Day may be kept on this year's last day.
  for (const its of [year, year + 1]) {
    for (const { name, month, day, nth, weekday, from } of RULES) {
      if (its < (from ?? 0)) continue;
      const on = day ?? nthWeekday(its, month, nth!, weekday!)!;
      const at = Date.UTC(its, month, on);
      found.push({ date: iso(at), name });
      const by = { 6: -1, 0: 1 }[new Date(at).getUTCDay()];
      if (day !== undefined && by !== undefined) found.push({ date: iso(at + by * 86_400_000), name: `${name} (observed)` });
    }
  }
  return found.filter((h) => h.date.startsWith(`${year}-`)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** The holiday that some words are, and nothing else, by whatever name; null for none. */
export function holidayIn(words: string): string | null {
  const name = words
    .toLowerCase()
    .replace(/\(?\bobserved\b\)?/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return RULES.find((r) => r.also.test(name))?.name ?? null;
}

/** A year as a model gives it, or this one when it gives none. */
function yearOf(said: unknown, today: string): number {
  const year = said === undefined || said === null || said === "" ? Number(today.slice(0, 4)) : Number(said);
  if (!Number.isInteger(year) || year < FIRST_YEAR || year > LAST_YEAR) throw new ToolError("invalid", `year: a year from ${FIRST_YEAR} to ${LAST_YEAR}`);
  return year;
}

/** What public_holidays gives back. */
export function publicHolidays(input: { year?: unknown }, today: string): object {
  const year = yearOf(input.year, today);
  return {
    country: "US",
    year,
    holidays: holidaysOf(year).map((h) => ({ ...h, weekday: DAYS[new Date(h.date).getUTCDay()] })),
    note: "The federal holidays. Copy these dates and weekdays exactly. To put them on a calendar, call add_calendar with holidays \"US\".",
  };
}
