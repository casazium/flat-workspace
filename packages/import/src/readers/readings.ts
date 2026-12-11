/**
 * Readings a member can choose for a CSV column the readers kept as text (M4 PR 3; docs/design/m4-import.md, "Scope"):
 * numbers written with thousands separators or a currency sign, with a dot or a comma for decimals, and dates written
 * day first, month first or year first, with slashes, dots or dashes. Under any reading but text, an empty cell and a
 * null token ("n/a", "null", "none", "-") are left empty.
 *
 * A reading fits a column only if it reads every cell, so a member's choice never turns a value into nothing.
 */

export type ReadingKey = "text" | "number" | "number-comma" | "date-ymd" | "date-dmy" | "date-mdy";
export const READING_KEYS: readonly ReadingKey[] = ["text", "number", "number-comma", "date-ymd", "date-dmy", "date-mdy"];

export type Read = { readonly ok: true; readonly value: string | number | null } | { readonly ok: false };
const NO: Read = { ok: false };
const EMPTY: Read = { ok: true, value: null };

export const NULL_TOKEN = /^(?:n\/?a|null|none|-)$/i;
const SPACES = /[  ]/g;
/** A sign, a currency sign before or after, and the digits between. */
const AMOUNT = /^(-)?([$€£¥])?\s?(-)?(\d[\d.,' ]*?)\s?([$€£¥])?$/;
/** Separators by decimal mark: the thousands separators each allows. */
const GROUPS: Record<"." | ",", string> = { ".": ", '", ",": ". '" };
const MAX_SIGNIFICANT = 15;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Digits with an optional thousands separator, used the same way throughout, and an optional decimal part. */
function digits(body: string, decimal: "." | ","): number | null {
  const groups = escape(GROUPS[decimal]);
  const d = escape(decimal);
  const grouped = new RegExp(`^(\\d{1,3})((?:([${groups}])\\d{3})(?:\\3\\d{3})*)?(?:${d}(\\d+))?$`);
  const plain = new RegExp(`^(\\d+)(?:${d}(\\d+))?$`);
  let whole: string;
  let fraction: string | undefined;
  const g = grouped.exec(body);
  if (g !== null && g[2] !== undefined) {
    whole = g[1]! + g[2].replaceAll(g[3]!, "");
    fraction = g[4];
  } else {
    const p = plain.exec(body);
    if (p === null) return null;
    whole = p[1]!;
    fraction = p[2];
  }
  // A leading zero on a whole number of more than one digit is a code ("007"), not a quantity.
  if (whole.length > 1 && whole.startsWith("0")) return null;
  const significant = (whole + (fraction ?? "")).replace(/^0+/, "");
  if (significant.length > MAX_SIGNIFICANT) return null;
  const value = Number(fraction === undefined ? whole : `${whole}.${fraction}`);
  return Number.isFinite(value) ? value : null;
}

function readNumber(cell: string, decimal: "." | ","): Read {
  const m = AMOUNT.exec(cell.replace(SPACES, " "));
  if (m === null) return NO;
  const [, before, sign, after, body, trailing] = m;
  if ((before !== undefined && after !== undefined) || (sign !== undefined && trailing !== undefined)) return NO;
  if (after !== undefined && sign === undefined) return NO;
  const value = digits(body!, decimal);
  if (value === null) return NO;
  const negative = before !== undefined || after !== undefined;
  return { ok: true, value: negative && value !== 0 ? -value : value };
}

const DATE_PARTS = /^(\d{1,4})([/.-])(\d{1,2})\2(\d{1,4})$/;

function days(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

/** A two-digit year as the nearest one people mean: 00–69 are 2000–2069, 70–99 are 1970–1999. */
const fullYear = (text: string): number | null => (text.length === 4 ? Number(text) : text.length === 2 ? (Number(text) < 70 ? 2000 : 1900) + Number(text) : null);

function readDate(cell: string, order: "ymd" | "dmy" | "mdy"): Read {
  const m = DATE_PARTS.exec(cell);
  if (m === null) return NO;
  const [a, , b, c] = [m[1]!, m[2]!, m[3]!, m[4]!];
  let year: number | null;
  let month: number;
  let day: number;
  if (order === "ymd") {
    if (a.length !== 4 || c.length > 2) return NO;
    [year, month, day] = [Number(a), Number(b), Number(c)];
  } else {
    if (a.length > 2) return NO;
    year = fullYear(c);
    [day, month] = order === "dmy" ? [Number(a), Number(b)] : [Number(b), Number(a)];
  }
  if (year === null || year < 1 || month < 1 || month > 12 || day < 1 || day > days(year, month)) return NO;
  const pad = (n: number, width: number) => String(n).padStart(width, "0");
  return { ok: true, value: `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}` };
}

/** A cell read one way: a value, empty, or no fit. Text keeps the cell as written, trimmed. */
export function readCell(key: ReadingKey, cell: string): Read {
  const t = cell.trim();
  if (key === "text") return t === "" ? EMPTY : { ok: true, value: t };
  if (t === "" || NULL_TOKEN.test(t)) return EMPTY;
  switch (key) {
    case "number":
      return readNumber(t, ".");
    case "number-comma":
      return readNumber(t, ",");
    case "date-ymd":
      return readDate(t, "ymd");
    case "date-dmy":
      return readDate(t, "dmy");
    case "date-mdy":
      return readDate(t, "mdy");
  }
}

/** The property type a reading writes. */
export const readingType = (key: ReadingKey): "text" | "number" | "date" => (key === "text" ? "text" : key.startsWith("number") ? "number" : "date");

/**
 * The readings other than text that read every cell of a column, in READING_KEYS order. None when the column has
 * nothing to read (every cell empty or a null token).
 */
export function readingsFor(cells: readonly string[]): ReadingKey[] {
  const solid = cells.map((c) => c.trim()).filter((c) => c !== "" && !NULL_TOKEN.test(c));
  if (solid.length === 0) return [];
  return READING_KEYS.filter((key) => key !== "text" && solid.every((c) => readCell(key, c).ok));
}
