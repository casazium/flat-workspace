import { ToolError } from "../agent/tools.ts";
import { dated, DAYS, labelOf, lengthOf, monthIn, MONTHS, NAME, plain, tablesIn, weekdayIn, weekdayOf, weekdays, yearsOf } from "./calendar.ts";
import { FIRST_YEAR, holidaysOf, holidayIn, LAST_YEAR, nthWeekday } from "./holidays.ts";
import { cellsOf } from "./tables.ts";

/**
 * A calendar drawn by the app (decision 0208). The model says which month and what goes on it; every date's place is
 * worked out here, where a small model gets it wrong. What comes of it is the text of a page, proposed like any other.
 */

export const MAX_MONTHS = 12;
export const MAX_NOTES = 200;
export const MAX_NOTE = 200;

type Month = { readonly year: number; readonly month: number };
/** A page's top-level block, as it is written in Markdown. */
export type PageBlock = { readonly id: string | null; readonly hash: string; readonly type: string; readonly markdown: string };
export type Drawn = { readonly title: string; readonly markdown: string; /** The block it goes in place of. */ readonly instead: PageBlock | null; /** What is on it, for the model to tell of. */ readonly holds: string };

const invalid = (message: string) => new ToolError("invalid", message);
const blank = (value: unknown): boolean => value === undefined || value === null || (typeof value === "string" && ["", "none", "null"].includes(value.trim().toLowerCase()));

function firstMonth(said: unknown, today: string): Month {
  const text = typeof said === "string" ? said.trim() : "";
  const at = /^(\d{4})-(\d{1,2})(?:-\d\d)?$/.exec(text);
  const named = at === null ? monthIn(text) : { month: Number(at[2]) - 1, year: Number(at[1]) };
  if (named.month === null || named.month < 0 || named.month > 11) throw invalid('month: write it as YYYY-MM, such as "2027-01"');
  const year = named.year ?? yearsOf(named.month, null, today)[0]!;
  if (year < 1900 || year > LAST_YEAR) throw invalid(`month: a year from 1900 to ${LAST_YEAR}`);
  return { year, month: named.month };
}

function count(said: unknown): number {
  if (blank(said)) return 1;
  const months = Number(said);
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) throw invalid(`months: how many, from 1 to ${MAX_MONTHS}`);
  return months;
}

const NTH: Readonly<Record<string, number>> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, fifth: 5, "5th": 5, last: -1 };
const BY_RULE = /^(?:on )?(?:the )?(every|each|first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last) ([a-z]+?)s?(?: (?:of|in) (.{1,60}))?$/i;
const THE_MONTH = /^(?:(?:the|each|every|this|next|that) )?months?$/i;
const MONTH_NAMES = new RegExp(`(?<!\\p{L})(?:${NAME})(?!\\p{L})`, "giu");
const DAY_OF_MONTH = new RegExp(`^(?:(${NAME})\\.? )?(\\d{1,2})(?:st|nd|rd|th)?(?:,? \\d{4})?$`, "iu");

/** The days of a month that a note's date names; null when it isn't one. */
function daysOf(said: string, { year, month }: Month): number[] | null {
  const words = said.trim();
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(words);
  if (iso !== null) {
    const [y, m, d] = [Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])];
    if (m > 11 || d < 1 || d > lengthOf(y, m)) return null;
    return y === year && m === month ? [d] : [];
  }
  const rule = BY_RULE.exec(words);
  if (rule !== null) {
    const weekday = weekdayIn(rule[2]!);
    if (weekday === null) return null;
    // "first Monday of February" is in no other month.
    if (rule[3] !== undefined && !THE_MONTH.test(rule[3])) {
      const named = [...rule[3].matchAll(MONTH_NAMES)].map((m) => monthIn(`${m[0].charAt(0).toUpperCase()}${m[0].slice(1)}`).month);
      const in_ = monthIn(rule[3]).year;
      if (named.length === 0) return null;
      if (!named.includes(month) || (in_ !== null && in_ !== year)) return [];
    }
    const which = rule[1]!.toLowerCase();
    if (which === "every" || which === "each") return [1, 2, 3, 4, 5].map((n) => nthWeekday(year, month, n, weekday)).filter((d) => d !== null);
    const day = nthWeekday(year, month, NTH[which]!, weekday);
    return day === null ? [] : [day];
  }
  const day = DAY_OF_MONTH.exec(words);
  if (day === null || Number(day[2]) < 1 || Number(day[2]) > 31) return null;
  const named = monthIn(words);
  if (day[1] !== undefined && named.month !== month) return [];
  return Number(day[2]) <= lengthOf(year, month) && (named.year ?? year) === year ? [Number(day[2])] : [];
}

const MARK = "(\\*\\*|__|~~|\\*|_|`|)";
const NUMBER = "(\\d{1,2})(?:st|nd|rd|th)?";
/** A cell's first line that is a date and nothing else, and one with words after the date. */
const ONLY_DATE = new RegExp(`^${MARK}(?:\\d{4}-(\\d\\d)-(\\d\\d)|(?:(${NAME})\\.? )?${NUMBER}|${NUMBER} (${NAME})\\.?)\\\\?\\.?\\1$`, "iu");
const DATE_FIRST = new RegExp(`^${MARK}(?:\\d{4}-(\\d\\d)-(\\d\\d)|(?:(${NAME})\\.? )?${NUMBER})\\1\\\\?[.:]?\\s+(\\S.*)$`, "isu");
type Cell = { day: number; month: number | null; /** As it is drawn: with the marks it has. */ written: string; lines: string[] };
/** A day's cell as its date and what is written on it, as written. Null where the two can't be told apart for sure. */
function cellIn(cell: string): Cell | null {
  const [first, ...rest] = cell.trim().split(/<br ?\/?>/i).map((t) => t.trim());
  const only = ONLY_DATE.exec(first!);
  const at = only ?? DATE_FIRST.exec(first!);
  if (at === null || dated(plain(first!)) === null) return null;
  const name = at[4] ?? (only === null ? undefined : at[7]);
  const day = Number(at[3] ?? at[5] ?? at[6]);
  const month = at[2] !== undefined ? Number(at[2]) - 1 : name === undefined ? null : monthIn(name.charAt(0).toUpperCase() + name.slice(1)).month;
  // A few words in brackets are beside the date, which they no longer are.
  const beside = only === null ? [at[6]!.replace(/^\(([^()]*)\)$/, "$1")] : [];
  return { day, month, written: `${at[1]}${day}${at[1]}`, lines: [...beside, ...rest] };
}

const NAMED_DAY = /\b(sun|mon|tues|wednes|thurs|fri|satur)days?\b/gi;
/**
 * What to say of notes that are all on other weekdays than the person named: told of the first Monday, a small model
 * works out its date, and takes a Sunday for it. Null when one is on such a day, or is given by its rule.
 */
export function otherDays(notes: unknown, said: string): string | null {
  const meant = new Set([...said.matchAll(NAMED_DAY)].map((m) => weekdayIn(m[1]!.slice(0, 3))!));
  if (meant.size === 0) return null;
  const dates = notesIn(notes).map((n) => n.date.trim());
  const on = dates.map((d) => (/^\d{4}-\d\d-\d\d$/.test(d) && !Number.isNaN(Date.parse(d)) ? new Date(d).getUTCDay() : null));
  if (on.length === 0 || on.some((d) => d === null || meant.has(d))) return null;
  return `notes: the person said ${[...meant].map((d) => DAYS[d]).join(" and ")}, and ${dates[0]} is a ${DAYS[on[0]!]}. Call again with the rule as the date, such as "every ${DAYS[[...meant][0]!]}" or "first ${DAYS[[...meant][0]!]}". If these dates are what the person asked for, make the same call again.`;
}

/** What a note may say in Markdown: a web address, a link, words that are marked, and a mark that is escaped already. */
const MARKED = new RegExp(
  [
    /https?:\/\/[^\s|<>\\`*[\]]+/,
    /\\[!-/:-@[-`{-~]/,
    /\[[^[\]`*_\\|<\n]{1,200}\]\([^()\s|<>\\]{1,200}\)/,
    // Around whole words: "5*3*2" is no italic.
    ...["\\*\\*", "~~", "\\*", "_"].map((m) => new RegExp(`(?<![\\p{L}\\p{N}*_~])${m}(?! )[^*_\`~[\\]\\\\<|\\n]+(?<! )${m}(?![\\p{L}\\p{N}*_~])`)),
    /`[^`\\|\n]+`/,
    /[\\[\]*_~`<|$]|=(?==)|(?<==)=/,
  ]
    .map((r) => r.source)
    .join("|"),
  "gu",
);
/** A note as it stands in a cell: whatever is in it, it ends neither the cell nor the line, and joins no other note. */
const inCell = (text: string): string =>
  text
    .replace(/<br ?\/?>|\r?\n|\\n/gi, "\n")
    .split("\n")
    .map((line) => line.trim().replace(MARKED, (m) => (m.length === 1 ? `\\${m}` : m)))
    .filter((line) => line !== "")
    .join("<br>");

/** The notes as they were meant: a small model writes the list as text, or as dates with their words. */
function notesIn(said: unknown): Array<{ date: string; text: string }> {
  let read = said;
  if (typeof read === "string") {
    if (blank(read)) return [];
    try {
      read = JSON.parse(read);
    } catch {
      throw invalid('notes: a list of {"date": "2027-01-18", "text": "..."}');
    }
  }
  if (blank(read)) return [];
  if (typeof read === "object" && !Array.isArray(read)) read = Object.hasOwn(read as object, "date") ? [read] : Object.entries(read as object).map(([date, text]) => ({ date, text }));
  if (!Array.isArray(read)) throw invalid('notes: a list of {"date": "2027-01-18", "text": "..."}');
  if (read.length > MAX_NOTES) throw invalid(`notes: at most ${MAX_NOTES}`);
  return read.map((note: unknown, i) => {
    const { date: day, rule, text } = (typeof note === "object" && note !== null ? note : {}) as Record<string, unknown>;
    // "every Friday" comes under a name of its own; refused, a small model works the Fridays out itself, wrong.
    const date = blank(day) ? rule : day;
    if ((typeof date !== "string" && typeof date !== "number") || typeof text !== "string" || text.trim() === "") throw invalid(`notes: number ${i + 1} needs a date and a text`);
    if (text.length > MAX_NOTE) throw invalid(`notes: number ${i + 1} is longer than ${MAX_NOTE} characters: say it shorter`);
    return { date: String(date), text };
  });
}

/** Languages whose calendars are known by their weekdays' names. English is read as 0207 reads it. */
const LOCALES = ["es", "fr", "de", "it", "pt", "nl", "sv", "da", "nb", "fi", "pl", "cs", "ro", "hu", "hr", "sk", "bg", "tr", "el", "uk", "ru", "ca", "id", "vi", "ar", "he", "ja", "ko", "zh", "zh-TW"];
const bare = (word: string) => word.toLowerCase().replace(/\.$/, "");
const known = new Map<string, string[]>();
/** Kept for the languages above, as a page may have many tables. */
function namesOf(locale: string, weekday: "long" | "short"): string[] {
  const names = known.get(`${locale} ${weekday}`) ?? [0, 1, 2, 3, 4, 5, 6].map((i) => bare(new Intl.DateTimeFormat(locale, { weekday, timeZone: "UTC" }).format(Date.UTC(2000, 0, 2 + i))));
  if (LOCALES.includes(locale)) known.set(`${locale} ${weekday}`, names);
  return names;
}
/** Each column's weekday in another language; null unless the headings are a week's. */
function weekdaysOf(header: readonly string[], locale: string): Array<number | null> | null {
  const [long, short] = [namesOf(locale, "long"), namesOf(locale, "short")];
  const days = header.map((cell) => [long.indexOf(bare(cell)), short.indexOf(bare(cell))].find((d) => d !== -1) ?? null);
  const named = days.filter((d) => d !== null);
  return named.length >= 5 && new Set(named).size === named.length ? days : null;
}
/** A text with that language's months by their English names, which is how `tablesIn` reads them. */
function inEnglish(text: string, locale: string, year: number): string {
  const names = new Map<string, string>();
  for (const [month, name] of MONTHS.entries()) {
    const at = Date.UTC(year, month, 1);
    names.set(new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(at).toLowerCase(), `${name} ${year}`);
    for (const one of [new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" }).format(at), new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", timeZone: "UTC" }).formatToParts(at).find((p) => p.type === "month")!.value]) if (/^\p{L}+$/u.test(one)) names.set(one.toLowerCase(), name);
  }
  const any = [...names.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(`(?<![\\p{L}\\p{N}])(?:${any.join("|")})(?![\\p{L}\\p{N}])`, "giu"), (m) => names.get(m.toLowerCase()) ?? m);
}

/** A week's headings and how their columns are set, as written. */
type Heads = { first: number; of: Map<number, { name: string; rule: string }> };
type Found = { block: PageBlock; heads: Heads; days: Map<number, string>; notes: Map<number, string[]> };
/** How many columns are weekdays: Norwegian and Swedish have most of their names in common. */
const named = (columns: ReadonlyArray<number | null>) => columns.filter((c) => c !== null).length;
/** The calendars of some months that are on the page, with what is written on their days, by month. */
function onPage(title: string, blocks: readonly PageBlock[], months: readonly Month[], asked: string): Map<Month, Found> {
  const found = new Map<Month, Found>();
  const starts: number[] = [];
  let lines = 0;
  for (const { markdown } of blocks) {
    starts.push(lines);
    lines += markdown.split("\n").length + 1;
  }
  const whole = blocks.map((b) => b.markdown).join("\n\n");
  const labels = new Map<string, Map<number, { label: ReturnType<typeof labelOf>; unsure: boolean }>>();
  /** What month each table is of, by the line it starts on. */
  const labelsIn = (locale: string) => {
    const known = labels.get(locale);
    if (known !== undefined) return known;
    const read = (text: string) => (locale === "en" ? text : inEnglish(text, locale, months[0]!.year));
    const page = monthIn(read(title));
    const all = new Map(tablesIn(read(whole), page).map((t) => [t.start, { label: labelOf({ ...t, unsure: false }, page), unsure: t.unsure }]));
    labels.set(locale, all);
    return all;
  };
  for (const [i, block] of blocks.entries()) {
    if (block.type !== "table" || block.id === null) continue;
    const [names, rules, ...rows] = block.markdown.split("\n").map(cellsOf);
    const header = names!.map(plain);
    const english = weekdays(header);
    const read = english !== null ? [{ locale: "en", columns: english }] : [asked, ...LOCALES].flatMap((locale) => [weekdaysOf(header, locale)].flatMap((columns) => (columns === null ? [] : [{ locale, columns }]))).sort((a, b) => named(b.columns) - named(a.columns));
    for (const { locale, columns } of read) {
      const { label, unsure } = labelsIn(locale).get(starts[i]!) ?? { label: null, unsure: true };
      const at = label === null ? undefined : months.find((m) => m.month === label.month && (label.year === null || label.year === m.year));
      if (at === undefined || found.has(at)) continue;
      const one = calendarIn(block, names!, rules!, rows, columns, at, unsure ? "must fit" : label!.year !== null ? "said" : "no year");
      if (one !== null) found.set(at, one);
      break;
    }
  }
  return found;
}

/** A table of weeks as the month's calendar; null when it is something else, or another year's. Refused when drawing it again would lose something. */
function calendarIn(block: PageBlock, names: readonly string[], rules: readonly string[], rows: readonly string[][], columns: ReadonlyArray<number | null>, { year, month }: Month, by: "said" | "no year" | "must fit"): Found | null {
  const all = rows.flatMap((row, r) => row.map((cell, c) => ({ cell: cell.trim(), r, weekday: columns[c] ?? null }))).filter(({ cell }) => cell !== "");
  const numbers = all.flatMap(({ cell, weekday }) => [weekday === null ? null : dated(plain(cell))].flatMap((d) => (d === null ? [] : [{ day: d.day, weekday }])));
  // Without the days of the months before and after.
  const [begin, stop] = [numbers.findIndex((n) => n.day < 15), numbers.findIndex((n, i) => i > 14 && n.day < 15 && numbers[i - 1]!.day >= 28)];
  const own = numbers.slice(Math.max(begin, 0), stop === -1 ? undefined : stop);
  // A week's plan under a month's name has few dates, or none.
  if (new Set(numbers.map((n) => n.day)).size < 14) return null;
  const right = (y: number) => own.every(({ day, weekday }) => weekdayOf(y, month, day) === weekday);
  if (by === "no year" && !right(year) && (right(year - 1) || right(year + 1))) return null;
  // Words above it name another month, too: then its dates have to say that it is this one.
  if (by === "must fit" && !right(year)) return null;
  const lost = (words: string) => invalid(`The calendar on the page has ${JSON.stringify(words.slice(0, 100))} where it can't be told to be a date of the month or a note on one, so it can't be drawn again without losing that. Change it with update_page.`);
  for (const [c, name] of names.entries()) if ((columns[c] ?? null) === null && plain(name) !== "") throw lost(plain(name));
  const [days, notes] = [new Map<number, string>(), new Map<number, string[]>()];
  let last = 0;
  for (const { cell, r, weekday } of all) {
    const one = weekday === null ? null : cellIn(cell);
    if (one === null) throw lost(cell);
    const beside = (one.month !== null && one.month !== month) || (r === 0 && last === 0 && one.day > 20) || (last >= 28 && one.day < 15) || one.day > lengthOf(year, month);
    // The days of the month before and after aren't drawn. A number out of its turn is no date: "20 eggs to buy".
    if (beside ? one.lines.some((l) => l !== "") : one.day <= last) throw lost(cell);
    if (beside) continue;
    last = one.day;
    days.set(one.day, one.written);
    if (one.lines.length > 0) notes.set(one.day, one.lines);
  }
  const of = new Map(columns.flatMap((d, c) => (d === null ? [] : [[d, { name: names[c]!.trim(), rule: (rules[c] ?? "---").trim() }] as const])));
  return { block, heads: { first: columns.find((c) => c !== null)!, of }, days, notes };
}

/** Without marks, case and a full stop, to tell a note that is there already: "C++" and "C#" are two. */
const same = (text: string): string => text.toLowerCase().replace(/[*_~`\\]/g, "").replace(/\s+/g, " ").trim().replace(/(?<![.!])[.!]+$/, "");

function language(said: unknown): string {
  if (blank(said)) return "en";
  try {
    return Intl.getCanonicalLocales(String(said))[0]!;
  } catch {
    throw invalid('language: a code such as "en" or "es"');
  }
}

/**
 * The calendar a call asks for. `page` is the one it goes on, when it is for a page that is there. `today` is a day as
 * YYYY-MM-DD.
 */
export function drawCalendar(input: Readonly<Record<string, unknown>>, page: { title: string; blocks: readonly PageBlock[] } | null, today: string): Drawn {
  const [start, months, notes, locale] = [firstMonth(input["month"], today), count(input["months"]), notesIn(input["notes"]), language(input["language"])];
  if (!blank(input["holidays"]) && !/^(?:us|usa|united states)$/i.test(String(input["holidays"]).trim())) throw invalid('holidays: only "US" is known. Put other holidays in notes, and tell the person to check their dates');
  const holidays = !blank(input["holidays"]);
  const begins = blank(input["weekStart"]) ? null : /^mon/i.test(String(input["weekStart"]).trim()) ? 1 : 0;
  const all: Month[] = Array.from({ length: months }, (_, i) => ({ year: start.year + Math.floor((start.month + i) / 12), month: (start.month + i) % 12 }));
  if (all.at(-1)!.year > LAST_YEAR) throw invalid(`months: none after ${LAST_YEAR}`);
  if (holidays && start.year < FIRST_YEAR) throw invalid(`holidays: known from ${FIRST_YEAR} on`);
  const nameOf = ({ year, month }: Month) => {
    const name = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(Date.UTC(year, month, 1));
    return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
  };
  const here = page === null ? new Map<Month, Found>() : onPage(page.title, page.blocks, all, locale);
  // Each goes in its own place, and a call is one change.
  if (months > 1 && here.size > 0) throw invalid(`The page has a calendar of ${[...here.keys()].map(nameOf).join(", ")} already. Call once for each of those alone, without months, and for the others apart from them`);
  const there = here.get(all[0]!) ?? null;
  const from = begins ?? there?.heads.first ?? 0;
  const columns = [0, 1, 2, 3, 4, 5, 6].map((i) => (i + from) % 7);
  // January 2, 2000 was a Sunday.
  const heads = columns.map((d) => there?.heads.of.get(d) ?? { name: new Intl.DateTimeFormat(there === null || !blank(input["language"]) ? locale : "en", { weekday: "short", timeZone: "UTC" }).format(Date.UTC(2000, 0, 2 + d)), rule: "---" });

  const used = new Set<number>();
  const told: string[] = [];
  const tell = ({ year, month }: Month, day: number, words: string) => told.push(`${DAYS[weekdayOf(year, month, day)]} ${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")} ${words}`);
  const text = all.map((at) => {
    const on = new Map<number, string[]>();
    const had = new Set<string>();
    const put = (day: number, words: string) => {
      // Kept by day, as comparing each note with all the others takes seconds for a year full of them.
      const key = `${day} ${same(words)}`;
      if (had.has(key) && same(words) !== "") return;
      had.add(key);
      on.set(day, on.get(day) ?? []).get(day)!.push(words);
    };
    // What is on it stays as it is, line by line, but for a holiday that the app puts on its day in this month.
    const ours = holidays ? holidaysOf(at.year).filter((h) => Number(h.date.slice(5, 7)) - 1 === at.month) : [];
    const placed = new Set(ours.map((h) => holidayIn(h.name)));
    const isOurs = (words: string) => placed.has(holidayIn(words) ?? "");
    for (const { date, name } of ours) {
      put(Number(date.slice(8)), name);
      tell(at, Number(date.slice(8)), name);
    }
    for (const [day, lines] of there?.notes ?? []) {
      const kept = lines.filter((t) => !isOurs(t));
      on.set(day, [...(on.get(day) ?? []), ...kept]);
      for (const t of kept) had.add(`${day} ${same(t)}`);
    }
    for (const [i, note] of notes.entries()) {
      const days = daysOf(note.date, at);
      if (days === null) throw invalid(`notes: ${JSON.stringify(note.date.slice(0, 50))} isn't a date. Write YYYY-MM-DD, or a rule such as "third Monday" or "every Friday"`);
      if (days.length > 0) used.add(i);
      // One in another month than the calendar's is left out, too: a year's were given for a month.
      if (holidays && holidayIn(note.text) !== null && (days.length === 0 || isOurs(note.text))) {
        used.add(i);
        continue;
      }
      for (const day of days) {
        put(day, inCell(note.text));
        tell(at, day, note.text);
      }
    }
    return { at, on };
  });
  const astray = notes.find((_, i) => !used.has(i));
  if (astray !== undefined) throw invalid(`notes: ${JSON.stringify(astray.date.slice(0, 50))} isn't in ${months === 1 ? nameOf(start) : `the months from ${nameOf(start)}`}`);

  const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  const title = typeof input["title"] === "string" && !blank(input["title"]) ? input["title"] : page !== null ? page.title : months === 1 ? nameOf(start) : `${nameOf(start)} – ${nameOf(all.at(-1)!)}`;
  const tables = text.map(({ at, on }) => {
    const first = (weekdayOf(at.year, at.month, 1) - from + 7) % 7;
    const cells = [...Array.from({ length: first }, () => ""), ...Array.from({ length: lengthOf(at.year, at.month) }, (_, i) => [there?.days.get(i + 1) ?? String(i + 1), ...(on.get(i + 1) ?? [])].join("<br>"))];
    while (cells.length % 7 !== 0) cells.push("");
    const table = [row(heads.map((h) => h.name)), row(heads.map((h) => h.rule)), ...Array.from({ length: cells.length / 7 }, (_, i) => row(cells.slice(i * 7, i * 7 + 7)))].join("\n");
    // Said already by the page's title, or by what stands above the one it replaces.
    return there !== null || (months === 1 && (page === null || page.blocks.every((b) => b.markdown === "")) && title.includes(nameOf(at))) ? table : `## ${nameOf(at)}\n\n${table}`;
  });
  return {
    title,
    markdown: tables.join("\n\n"),
    instead: there?.block ?? null,
    holds: `${months === 1 ? nameOf(start) : `${months} months from ${nameOf(start)}`}, drawn by the app with every date on its weekday.${told.length === 0 ? "" : ` On it: ${told.slice(0, 40).join("; ")}${told.length > 40 ? "; and more" : ""}.`}`,
  };
}
