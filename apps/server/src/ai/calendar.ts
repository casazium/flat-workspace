import { cellsOf, read } from "./tables.ts";

/**
 * Dates in a page's tables, checked against the real ones (decision 0207). Small models know that a month is laid out in
 * weeks, and work out wrong which day it begins on: every date is then under the wrong weekday, and holidays go with it.
 * In a list, or in a sentence, they write the wrong weekday beside the date.
 *
 * Only English names are read. What can't be told to be dates is left alone.
 */

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
export const NAME = "Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?";
/** A month in some words. "may" and "march" are words of their own: a small letter counts only before a year. */
const MONTH = new RegExp(`(?<![\\p{L}\\p{N}])(${NAME})(?!\\p{L})(,? \\d{4}(?!\\d))?`, "giu");
const YEAR = /(?<!\d)(1[89]\d\d|2[01]\d\d)(?!\d)/g;
/** Different dates in two weeks: a table with fewer isn't a calendar. */
const FEWEST_DATES = 14;
const IN_ORDER = 0.8;
/** With so many dates in place, "10 km" in a row between them is no date. */
const SURE = 10;

const monthOf = (word: string): number => MONTHS.findIndex((m) => m.slice(0, 3).toLowerCase() === word.slice(0, 3).toLowerCase());
export const lengthOf = (year: number, month: number): number => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
/** 0 for Sunday. */
export const weekdayOf = (year: number, month: number, day: number): number => new Date(Date.UTC(year, month, day)).getUTCDay();

/** A cell's words, without its marks, tags and brackets around what it starts with. */
export const plain = (cell: string): string =>
  cell
    .replace(/<[^<>]{1,20}>/g, " ")
    .replace(/[*_`~]/g, "")
    .replace(/^[\s()[\]\p{Extended_Pictographic}\u{FE0F}]+/u, "")
    .trim();

/** The weekday that some words are, and nothing else; null for none. */
export function weekdayIn(words: string): number | null {
  const word = words.toLowerCase().replace(/\.$/, "");
  if (word.length < 2 || word.length > 9) return null;
  const at = DAYS.findIndex((d) => d.toLowerCase().startsWith(word) || (word === "weds" && d === "Wednesday"));
  return at === -1 ? null : at;
}

const LETTERS = ["SMTWTFS", "MTWTFSS"];
/** Each column's weekday, or null for a column that has none; null unless it heads a week. */
export function weekdays(header: readonly string[]): Array<number | null> | null {
  // The week's number may come first.
  for (const skip of [0, 1]) {
    const letters = LETTERS.indexOf(header.slice(skip).join("").toUpperCase());
    if (letters !== -1 && header.length === 7 + skip) return header.map((_, i) => (i < skip ? null : (i - skip + letters) % 7));
  }
  const alone: Readonly<Record<string, number>> = { M: 1, T: 2, W: 3, F: 5 };
  const days = header.map((cell) => weekdayIn(cell) ?? (Object.hasOwn(alone, cell) ? alone[cell]! : null));
  const named = days.filter((d) => d !== null);
  return named.length >= 5 && new Set(named).size === named.length ? days : null;
}

type Dated = { day: number; weekday: number; /** The month the cell itself names. */ month: number | null; /** Which of the table's rows it is in. */ row: number; /** A word with a small letter follows it, so that it may be a number of something: "10 km". */ loose: boolean };
const BEFORE_DAY = new RegExp(`^(${NAME})\\.?\\s+(?=\\d)`, "iu");
const AFTER_DAY = new RegExp(`^\\s+(${NAME})(?!\\p{L})`, "iu");
/** The date a cell starts with: "1", "1 New Year's Day", "Jan 1", "2027-01-01", and not "9:30", "8 am" or "10%". */
export function dated(cell: string): { day: number; month: number | null; loose: boolean } | null {
  const whole = /^\d{4}-(\d\d)-(\d\d)(?!\d)/.exec(cell);
  if (whole !== null) return { day: Number(whole[2]), month: Number(whole[1]) - 1, loose: false };
  const before = BEFORE_DAY.exec(cell);
  const rest = cell.slice(before?.[0].length ?? 0, (before?.[0].length ?? 0) + 40);
  const at = /^(\d{1,2})(?:st|nd|rd|th)?(?!\d|[:.,/-]\d|\s*%|\s*(?:[ap]\.?m\b|h\b|hours?\b|min))/iu.exec(rest);
  if (at === null) return null;
  const day = Number(at[1]);
  const named = before?.[1] ?? AFTER_DAY.exec(rest.slice(at[0].length))?.[1];
  return day < 1 || day > 31 ? null : { day, month: named === undefined ? null : monthOf(named), loose: /^\d+ \p{Ll}/u.test(rest) };
}

type Named = { month: number | null; year: number | null };
/** The one month some words name, and the one year. */
export function monthIn(words: string): Named {
  const found = [...words.slice(0, 2_000).matchAll(MONTH)].filter((m) => m[2] !== undefined || /^\p{Lu}/u.test(m[1]!));
  const months = new Set(found.map((m) => monthOf(m[1]!)));
  const years = new Set([...words.slice(0, 2_000).matchAll(YEAR)].map((m) => Number(m[1])));
  return { month: months.size === 1 ? [...months][0]! : null, year: years.size === 1 ? [...years][0]! : null };
}

/** A line that is a month's name and little else, which stands for a heading. */
const CAPTION = new RegExp(`^[\\s*_#]*(?:${NAME})(?:,?\\s+\\d{4})?(?:\\s+calendar)?[\\s*_:#]*(?:calendar)?:?\\s*$`, "iu");

type Table = { /** The line it starts on. */ start: number; header: string[]; rows: string[][]; /** What the words above it name. */ near: Named; /** Whether those words leave open which month it is. */ unsure: boolean; /** The year last named in a heading above. */ year: number | null };
export function tablesIn(markdown: string, page: Named): Table[] {
  const lines = markdown.split("\n");
  const { tables, others } = read(lines);
  const found: Table[] = [];
  let near: Named = { month: null, year: null };
  let unsure = false;
  let year: number | null = null;
  let next = 0;
  for (const { start, end } of tables) {
    for (; next < others.length && others[next]! < start; next++) {
      const line = lines[others[next]!]!;
      const heading = /^ {0,3}#{1,6}\s/.test(line) || (line.length < 200 && /^\s*(\*\*|__)[^*_]+\1:?\s*$/.test(line));
      const it = monthIn(line);
      if (heading || (line.length < 100 && CAPTION.test(line))) {
        near = it;
        year = it.year ?? year;
        // "Next month", above a second table, isn't the month of the title.
        unsure = it.month === null && found.length > 0;
      } else if (it.month !== null && it.month !== (near.month ?? page.month)) unsure = true;
    }
    found.push({ start, header: cellsOf(lines[start]!).map(plain), rows: lines.slice(start + 2, end).map((l) => cellsOf(l).map(plain)), near, unsure, year });
  }
  return found;
}

function isCalendar(dates: readonly Dated[]): boolean {
  // A working week's dates leave two out, and so do weekends with something else in them.
  const next = dates.slice(1).filter((d, i) => (d.day > dates[i]!.day && d.day <= dates[i]!.day + 3) || (d.day <= 3 && dates[i]!.day >= 28)).length;
  return new Set(dates.map((d) => d.day)).size >= FEWEST_DATES && next >= (dates.length - 1) * IN_ORDER;
}

/** Whether every date is under its weekday. Another number may be there beside the right one: "3 people". */
function fits(dates: readonly Dated[], year: number, month: number): boolean {
  const beside = (by: number) => [new Date(Date.UTC(year, month + by, 1))].map((d) => [d.getUTCFullYear(), d.getUTCMonth()] as const)[0]!;
  const [before, after] = [beside(-1), beside(1)];
  const wrong = new Set<number>();
  const loose = new Set<number>();
  const right = new Set<number>();
  let last = 0;
  for (const d of dates) {
    const own = d.month === null || d.month === month;
    if (own && d.day <= lengthOf(year, month) && weekdayOf(year, month, d.day) === d.weekday) right.add(d.day);
    // The days of the month before in the first week, and of the next one after the last.
    else if (!(d.row === 0 && d.day > 20 && weekdayOf(...before, d.day) === d.weekday) && !(last >= 25 && d.day < 15 && weekdayOf(...after, d.day) === d.weekday) && own) (d.loose ? loose : wrong).add(d.day);
    last = Math.max(last, d.day);
  }
  return [...wrong, ...(right.size >= SURE ? [] : loose)].every((day) => right.has(day));
}

/** The month as it is, under the same headings. */
function layout(header: readonly string[], columns: ReadonlyArray<number | null>, year: number, month: number): string {
  const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const rows: string[] = [];
  const first = columns.find((c) => c !== null)!;
  let week = new Map<number, number>();
  const end = () => {
    const cells = columns.map((c) => (c === null ? "" : String(week.get(c) ?? "")));
    if (cells.some((c) => c !== "")) rows.push(row(cells));
    week = new Map();
  };
  for (let day = 1; day <= lengthOf(year, month); day++) {
    const weekday = weekdayOf(year, month, day);
    if (weekday === first) end();
    week.set(weekday, day);
  }
  end();
  return [row(header), row(header.map(() => "---")), ...rows].join("\n");
}

const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WHOLE_DATE = new RegExp(`^(?:(${NAME})\\.?\\s+(\\d{1,2})|(\\d{1,2})\\s+(${NAME})\\.?)(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?$`, "iu");
/** The date that a cell is, and nothing else. */
function dateIn(cell: string): { year: number | null; month: number; day: number } | null {
  if (cell.length > 30) return null;
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(cell);
  const at = iso === null ? WHOLE_DATE.exec(cell) : null;
  if (iso === null && at === null) return null;
  const date = iso !== null ? { year: Number(iso[1]), month: Number(iso[2]) - 1, day: Number(iso[3]) } : { year: at![5] === undefined ? null : Number(at![5]), month: monthOf((at![1] ?? at![4])!), day: Number(at![2] ?? at![3]) };
  return date.month >= 0 && date.month < 12 && date.day >= 1 && date.day <= 31 ? date : null;
}

const DAY = "(Sun|Mon|Tues?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?)(?:day)?\\.?";
/** A whole date with its weekday right beside it: "Monday, January 18, 2027", "January 18, 2027 (Monday)". */
const BESIDE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${DAY},? (?=(?:${NAME})|\\d))?(?:(${NAME})\\.? (\\d{1,2})|(\\d{1,2}) (${NAME})\\.?)(?:st|nd|rd|th)?,? (\\d{4})(?!\\d)(?:(?: \\(|, | [–-] )${DAY}(?!\\p{L}))?`, "giu");

/** Without a year a month is this year's or the next one's, or one just past; first comes the one that is still to come. */
export function yearsOf(month: number, said: number | null, today: string): number[] {
  const [thisYear, thisMonth] = [Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1];
  if (said !== null) return [said];
  return month < thisMonth ? [thisYear + 1, thisYear] : [thisYear, thisYear + 1, ...(month - thisMonth >= 6 ? [thisYear - 1] : [])];
}

/** The month a table of weeks is of, by the words above it or the page's title; null when they don't say. */
export function labelOf({ near, unsure, year }: Pick<Table, "near" | "unsure" | "year">, page: Named): { month: number; year: number | null } | null {
  const month = near.month ?? page.month;
  return month === null || unsure ? null : { month, year: near.year ?? page.year ?? year };
}

/** A month whose dates are wrong: what it is, to know it by, and what to say of it. */
export type WrongMonth = { readonly month: string; readonly says: string };
/** So many at a time: a year's. */
const MOST = 12;

/**
 * The months whose dates are wrong in a page's text, in words that tell a model how to mend them. `title` is the
 * page's, and `today` a day as YYYY-MM-DD.
 */
export function wrongMonths(title: string, markdown: string, today: string): WrongMonth[] {
  const page = monthIn(title);
  const found = new Map<string, { layout: string; first: string; lines: string[] }>();
  const add = (year: number, month: number, header: readonly string[], columns: ReadonlyArray<number | null>, line?: string) => {
    const key = `${MONTHS[month]} ${year}`;
    const one = found.get(key) ?? { layout: layout(header, columns, year, month), first: `${MONTHS[month]} 1, ${year} is a ${DAYS[weekdayOf(year, month, 1)]}, and the month has ${lengthOf(year, month)} days.`, lines: [] };
    if (line !== undefined && one.lines.length < 31) one.lines.push(line);
    found.set(key, one);
  };
  const check = (year: number, month: number, day: number, weekday: number) => {
    if (day <= lengthOf(year, month) && weekdayOf(year, month, day) === weekday) return;
    const words = `${MONTHS[month]} ${day}, ${year}`;
    add(year, month, WEEK, [0, 1, 2, 3, 4, 5, 6], day > lengthOf(year, month) ? `There is no ${words}.` : `${words} is a ${DAYS[weekdayOf(year, month, day)]}, not a ${DAYS[weekday]}.`);
  };
  for (const { header, rows, near, unsure, year: above } of tablesIn(markdown, page)) {
    const columns = weekdays(header);
    if (columns !== null) {
      const label = labelOf({ near, unsure, year: above }, page);
      if (label === null) continue;
      const { month } = label;
      const dates = rows.flatMap((cells, row) =>
        cells.flatMap((cell, c) => {
          const weekday = columns[c] ?? null;
          const date = weekday === null ? null : dated(cell);
          return date === null ? [] : [{ ...date, weekday: weekday!, row }];
        }),
      );
      const years = yearsOf(month, label.year, today);
      if (isCalendar(dates) && !years.some((year) => fits(dates, year, month))) add(years[0]!, month, header, columns);
      continue;
    }
    // Not a day that something is moved to, or that comes every week: "Observed", "Meets".
    const [dateAt, dayAt] = [header.findIndex((h) => /^(?:date|when)$/i.test(h)), header.findIndex((h) => /^(?:day|weekday|day of (?:the )?week)$/i.test(h))];
    if (dateAt === -1 || dayAt === -1) continue;
    for (const cells of rows) {
      const [date, weekday] = [dateIn(cells[dateAt] ?? ""), weekdayIn(cells[dayAt] ?? "")];
      if (date === null || weekday === null) continue;
      const { year: said, month, day } = date;
      const years = yearsOf(month, said ?? near.year ?? page.year ?? above, today);
      if (years.some((year) => day <= lengthOf(year, month) && weekdayOf(year, month, day) === weekday)) continue;
      check(years[0]!, month, day, weekday);
    }
  }
  const lines = markdown.split("\n");
  for (const at of read(lines).others) {
    // Without the marks that bold words have.
    for (const m of lines[at]!.replace(/[*_]/g, "").matchAll(BESIDE)) {
      const weekday = m[1] ?? m[7];
      const day = Number(m[3] ?? m[4]);
      if (weekday !== undefined && day >= 1 && day <= 31) check(Number(m[6]), monthOf((m[2] ?? m[5])!), day, weekdayIn(weekday)!);
    }
  }
  return [...found].slice(0, MOST).map(([month, { layout, first, lines }]) => ({ month, says: `${[...lines, first].join(" ")} This is how its dates go:\n\n${layout}` }));
}
