import { isSafeUrl } from "@workspace/editor";
import type { PropertyType } from "@workspace/schema";
import type { JsonValue } from "../types.ts";

/** CSV column type inference (design section 9). A column is typed only if every non-empty cell parses. */

export type Inferred = {
  type: PropertyType;
  format?: "plain" | "percent";
  confidence: "certain" | "needs-confirmation";
  candidates: PropertyType[];
  note?: string;
  options?: string[];
  convert: (cell: string) => JsonValue;
};

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|z|[+-]\d{2}:\d{2})?)?$/;
const BOOLEAN_HEADER = /^(?:is|has)[_\s-]|^(?:active|enabled|done|completed?)$/i;
const VERSION_HEADER = /(?:^|[_\s-])(?:version|ver|release)$/i;
const ID_HEADER = /(?:^|[_\s-])(?:id|zip|zipcode|postal|postcode|phone|tel|sku|code|account|ssn|ein)$/i;
const PAIRS: [string, string][] = [["true", "false"], ["yes", "no"], ["on", "off"], ["y", "n"]];

/** A plain decimal that survives conversion: at most 15 significant digits, no -0. */
export function parseNumber(cell: string): number | null {
  if (cell.length > 40 || !NUMBER.test(cell)) return null;
  const digits = cell.replace(/^-/, "").replace(".", "").replace(/^0+/, "");
  if (digits.length > 15) return null;
  const value = Number(cell);
  if (Object.is(value, -0) || (value === 0 && cell.startsWith("-"))) return null;
  const fraction = cell.includes(".") ? cell.length - cell.indexOf(".") - 1 : 0;
  if (fraction > 100 || value.toFixed(fraction) !== cell) return null;
  return value;
}

/** "45%" as the app stores a percentage, a share of one: 0.45, by the digits as written, so 7% is 0.07 and not a hair off. */
export function parsePercent(cell: string): number | null {
  if (!cell.endsWith("%")) return null;
  const digits = cell.slice(0, -1);
  return parseNumber(digits) === null ? null : Number(`${digits}e-2`);
}

export function isIsoDate(cell: string): boolean {
  const m = ISO_DATE.exec(cell);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day > days) return false;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6] ?? 0) > 59)) return false;
  const zone = m[7];
  if (zone && zone.length === 6 && (Number(zone.slice(1, 3)) > 14 || Number(zone.slice(4, 6)) > 59)) return false;
  return true;
}

const caseOf = (s: string) => (s === s.toLowerCase() ? "lower" : s === s.toUpperCase() ? "upper" : s === s[0]!.toUpperCase() + s.slice(1).toLowerCase() ? "title" : "mixed");

function booleanPair(cells: readonly string[]): [string, string] | null {
  const lower = new Set(cells.map((c) => c.toLowerCase()));
  if (lower.size !== 2) return null;
  const pair = PAIRS.find(([t, f]) => lower.has(t) && lower.has(f));
  if (!pair) return null;
  const cases = new Set(cells.map(caseOf));
  return cases.size === 1 && !cases.has("mixed") ? pair : null;
}

/** Why a number column might really be something else. */
function numberDoubt(cells: readonly string[], header: string): string | null {
  const fractions = cells.map((c) => (c.includes(".") ? c.length - c.indexOf(".") - 1 : 0));
  const decimals = cells.filter((c) => c.includes("."));
  if (decimals.length > 0 && decimals.every((c) => /^-?[1-9]\d{0,2}\.\d{3}$/.test(c))) return "values with three decimals may use a dot as the thousands separator";
  if (VERSION_HEADER.test(header.trim()) && fractions.some((f) => f > 0)) return "values under this name look like version numbers";
  if (ID_HEADER.test(header.trim()) && fractions.every((f) => f === 0)) return "values under this name look like identifiers, not quantities";
  const allDecimal = fractions.every((f) => f > 0);
  const shortInt = cells.every((c) => c.replace("-", "").split(".")[0]!.length <= 2);
  if (allDecimal && shortInt && fractions.every((f) => f === 1)) {
    return "values look like version numbers";
  }
  if (fractions.every((f) => f === 0)) {
    const lengths = new Set(cells.map((c) => c.length));
    if (lengths.size === 1 && cells[0]!.replace("-", "").length >= 5) return "equal-length integers may be codes or phone numbers";
  }
  return null;
}

const GROUPED = /^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/;
const CURRENCY = /^[$€£¥]\s?-?\d[\d.,]*$|^-?\d[\d.,]*\s?[$€£¥]$/;
const SLASH_DATE = /^\d{1,2}[/.]\d{1,2}[/.]\d{2,4}$|^\d{4}[/.]\d{1,2}[/.]\d{1,2}$/;
const NULL_TOKEN = /^(?:n\/?a|null|none|-)$/i;

/** Types a text column resembles, for the later confirmation step. */
function resemblance(cells: readonly string[]): PropertyType[] {
  const solid = cells.filter((c) => !NULL_TOKEN.test(c));
  if (solid.length === 0) return [];
  const out: PropertyType[] = [];
  if (solid.every((c) => parseNumber(c) !== null || GROUPED.test(c) || CURRENCY.test(c))) out.push("number");
  if (solid.every((c) => isIsoDate(c) || SLASH_DATE.test(c))) out.push("date");
  return out;
}

export function inferColumn(header: string, column: readonly string[]): Inferred {
  const cells = column.filter((c) => c !== "");
  const asText: Inferred = { type: "text", confidence: "certain", candidates: [], convert: (c) => c };
  if (cells.length === 0) return asText;

  const fits: PropertyType[] = [];
  const pair = booleanPair(cells);
  const zeroOne = cells.every((c) => c === "0" || c === "1") && new Set(cells).size === 2 && BOOLEAN_HEADER.test(header.trim());
  if (pair || zeroOne) fits.push("checkbox");
  const numeric = cells.every((c) => parseNumber(c) !== null);
  const percent = !numeric && cells.every((c) => parsePercent(c) !== null);
  if (numeric || percent) fits.push("number");
  const dates = cells.every(isIsoDate);
  if (dates) fits.push("date");
  const urls = cells.every((c) => /^https?:\/\//i.test(c) && isSafeUrl(c));
  if (urls) fits.push("url");
  const distinct = [...new Set(cells)];
  const select = distinct.length <= 20 && cells.length >= 4 && distinct.length * 2 <= cells.length;
  if (select) fits.push("select");

  const candidates = (type: PropertyType) => fits.filter((f) => f !== type);
  if (pair) {
    const truthy = pair[0];
    return {
      type: "checkbox",
      confidence: pair[0] === "true" ? "certain" : "needs-confirmation",
      candidates: candidates("checkbox"),
      convert: (c) => c.toLowerCase() === truthy,
    };
  }
  if (zeroOne) return { type: "checkbox", confidence: "needs-confirmation", candidates: candidates("checkbox"), note: "1 and 0 read as true and false from the column name", convert: (c) => c === "1" };
  if (numeric) {
    const doubt = numberDoubt(cells, header);
    return {
      type: "number",
      format: "plain",
      confidence: doubt ? "needs-confirmation" : "certain",
      candidates: doubt ? [...candidates("number"), "text"] : candidates("number"),
      ...(doubt ? { note: doubt } : {}),
      convert: (c) => parseNumber(c),
    };
  }
  if (percent) return { type: "number", format: "percent", confidence: "certain", candidates: candidates("number"), convert: parsePercent };
  if (dates) return { type: "date", confidence: "certain", candidates: candidates("date"), convert: (c) => c };
  if (urls) return { type: "url", confidence: "certain", candidates: candidates("url"), convert: (c) => c };
  if (select) return { type: "select", confidence: "needs-confirmation", candidates: candidates("select"), options: distinct, convert: (c) => c };
  return { ...asText, candidates: resemblance(cells) };
}

