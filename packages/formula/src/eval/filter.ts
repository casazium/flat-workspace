import type { Property, View } from "@workspace/schema";
import { daysFromCivil, daysInMonth, MAX_DAY, MAX_INSTANT, MIN_DAY, MIN_INSTANT, MS_PER_DAY } from "./calendar.ts";
import { compareValues, isBlank, type CompareOp } from "./compare.ts";
import { UNCHARGED, type DateContext } from "./convert.ts";
import { findFolded, prepareFindFolded } from "./functions-text.ts";
import { foldKey } from "./unicode.ts";
import { WORK } from "./work.ts";
import { type DateTimeValue, type DateValue, type Value } from "./value.ts";

/** View filters (design section 7). A filter is not a formula: it decodes its value from exact JSON shapes. */
export type FilterOperator = "equals" | "notEquals" | "greaterThan" | "lessThan" | "before" | "after" | "contains" | "isEmpty" | "isNotEmpty";
export type FilterPropertyType = "text" | "url" | "number" | "checkbox" | "select" | "multiSelect" | "person" | "relation" | "date" | "formula" | "rollup";

/** What the filter sees of a row: a value, a select option id, or the item ids of a multi-value property. */
export type FilterCell =
  | { kind: "value"; value: Value }
  | { kind: "option"; id: string | null; live: boolean }
  | { kind: "items"; ids: readonly string[] };

export type FilterResult = { match: boolean; warning?: "undecodable" };

// Shared and frozen, so a caller that writes to one result can't change later ones.
const NO_MATCH: FilterResult = Object.freeze({ match: false });
const UNDECODABLE: FilterResult = Object.freeze({ match: false, warning: "undecodable" });
const result = (match: boolean): FilterResult => ({ match });

const DAY_TEXT = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const INSTANT_TEXT = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?([Zz]|[+-][0-9]{2}:[0-9]{2})$/;

export function decodeDay(text: string): DateValue | null {
  WORK.textCodePoints += text.length;
  const match = DAY_TEXT.exec(text);
  if (match === null) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  const days = daysFromCivil(year, month, day);
  return days < MIN_DAY || days > MAX_DAY ? null : { t: "date", days };
}

export function decodeInstant(text: string): DateTimeValue | null {
  WORK.textCodePoints += text.length;
  const match = INSTANT_TEXT.exec(text);
  if (match === null) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59 || second > 59) return null;
  let offset = 0;
  if (match[8] !== "Z" && match[8] !== "z") {
    const [h, m] = match[8]!.slice(1).split(":").map(Number) as [number, number];
    if (h > 23 || m > 59) return null;
    offset = (h * 60 + m) * 60_000 * (match[8]!.startsWith("-") ? -1 : 1);
  }
  const millis = Number((match[7] ?? "").padEnd(3, "0").slice(0, 3));
  const ms = daysFromCivil(year, month, day) * MS_PER_DAY + hour * 3_600_000 + minute * 60_000 + second * 1000 + millis - offset;
  return ms < MIN_INSTANT || ms > MAX_INSTANT ? null : { t: "datetime", ms };
}

const decodeDate = (raw: string): Value | null => decodeDay(raw) ?? decodeInstant(raw);

/** The decoded filter value for a property type, or null when its JSON shape doesn't decode. */
function decode(type: FilterPropertyType, raw: unknown): Value | null {
  switch (type) {
    case "number":
      return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    case "checkbox":
      return typeof raw === "boolean" ? raw : null;
    case "date":
      return typeof raw === "string" ? decodeDate(raw) : null;
    case "formula":
    case "rollup":
      if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
      return typeof raw === "boolean" || typeof raw === "string" ? raw : null;
    default:
      return typeof raw === "string" ? raw : null;
  }
}

const kindOf = (value: Value) => (typeof value === "object" ? value.t : typeof value);

const toDateOnly = (value: DateValue | DateTimeValue, context: DateContext): DateValue =>
  value.t === "date" ? value : { t: "date", days: Math.floor((value.ms + context.offsetSeconds(value.ms) * 1000) / MS_PER_DAY) };

const ORDERED: Partial<Record<FilterOperator, CompareOp>> = { greaterThan: ">", lessThan: "<", before: "<", after: ">" };

/** One value cell against a decoded value whose type matches it. */
function matchValue(operator: FilterOperator, cell: Value, wanted: Value, context: DateContext): boolean {
  const compare = (op: CompareOp, a: Value, b: Value) => compareValues(op, a, b, context) === true;
  if (typeof wanted === "string") {
    if (operator === "equals") return compare("=", cell, wanted);
    if (operator === "notEquals") return compare("<>", cell, wanted);
    return operator === "contains" && wanted !== "" && findFolded(wanted, cell as string) > 0;
  }
  if (typeof wanted === "number") {
    if (operator === "equals") return compare("=", cell, wanted);
    if (operator === "notEquals") return compare("<>", cell, wanted);
    return (operator === "greaterThan" || operator === "lessThan") && compare(ORDERED[operator]!, cell, wanted);
  }
  if (typeof wanted === "boolean") {
    if (operator === "equals") return compare("=", cell, wanted);
    return operator === "notEquals" && compare("<>", cell, wanted);
  }
  const date = cell as DateValue | DateTimeValue;
  const left = (wanted as DateValue | DateTimeValue).t === "date" ? toDateOnly(date, context) : date;
  if (operator === "equals") return compare("=", left, wanted);
  if (operator === "notEquals") return compare("<>", left, wanted);
  return (operator === "before" || operator === "after") && compare(ORDERED[operator]!, left, wanted);
}

const isDateCell = (value: Value) => typeof value === "object" && (value.t === "date" || value.t === "datetime");

const isBlankCell = (cell: FilterCell) => (cell.kind === "value" ? isBlank(cell.value) : cell.kind === "option" ? cell.id === null || !cell.live : cell.ids.length === 0);

/**
 * Whether a row matches. A value that doesn't decode matches nothing and carries a warning. This is the reference
 * definition; views use `prepareFilter`, which must agree with it on every input.
 */
export function filterMatches(type: FilterPropertyType, operator: FilterOperator, raw: unknown, cell: FilterCell, context: DateContext): FilterResult {
  const blank = isBlankCell(cell);
  if (operator === "isEmpty") return result(blank);
  if (operator === "isNotEmpty") return result(!blank);
  const wanted = decode(type, raw);
  if (wanted === null) return UNDECODABLE;

  if (cell.kind === "items") {
    const has = cell.ids.includes(wanted as string);
    if (operator === "equals" || operator === "contains") return result(has);
    return result(operator === "notEquals" && !has);
  }
  if (blank) return NO_MATCH;
  if (cell.kind === "option") {
    if (operator === "equals") return result(cell.id === wanted);
    return result(operator === "notEquals" && cell.id !== wanted);
  }
  // An Error cell never has the decoded value's type, so only isNotEmpty can match it.
  const value = cell.value;
  if (type === "formula" || type === "rollup") {
    if (typeof value === "object" && value.t === "list") {
      if (typeof wanted === "boolean" || typeof wanted === "number" || typeof wanted === "string") {
        const any = value.items.some((item) => compareValues("=", item, wanted, context) === true);
        if (operator === "equals" || operator === "contains") return result(any);
        return result(operator === "notEquals" && !any);
      }
      return NO_MATCH;
    }
    if (isDateCell(value) && typeof wanted === "string") {
      const date = decodeDate(wanted);
      return date === null ? NO_MATCH : result(operator !== "contains" && matchValue(operator, value, date, context));
    }
    return kindOf(value) === kindOf(wanted) ? result(matchValue(operator, value, wanted, context)) : NO_MATCH;
  }
  const isDateType = typeof wanted === "object";
  if (isDateType ? !isDateCell(value) : kindOf(value) !== kindOf(wanted)) return NO_MATCH;
  if (type === "date" && operator === "contains") return NO_MATCH;
  return result(matchValue(operator, value, wanted, context));
}

/** One of a view's filters, as the schema stores it. */
export type FilterSpec = View["filters"][number];

/** A filter with its per-filter work done once, applied to each row's cell. */
export type PreparedFilter = (cell: FilterCell) => FilterResult;

const OPERATORS: ReadonlySet<string> = new Set<FilterOperator>(["equals", "notEquals", "greaterThan", "lessThan", "before", "after", "contains", "isEmpty", "isNotEmpty"]);
const MATCH: FilterResult = Object.freeze({ match: true });
const MISS: FilterResult = Object.freeze({ match: false });
const answer = (match: boolean) => (match ? MATCH : MISS);

/**
 * `compareValues("=", value, wanted)` is TRUE, with a Text value's folded key computed once. Text `""` is Empty, so it
 * equals only a blank; any other Text equals only Text with the same key.
 */
function prepareEquals(wanted: Value, context: DateContext): (value: Value) => boolean {
  if (typeof wanted !== "string") return (value) => compareValues("=", value, wanted, context) === true;
  if (wanted === "") return isBlank;
  const key = foldKey(wanted, UNCHARGED);
  return (value) => typeof value === "string" && value !== "" && foldKey(value, UNCHARGED) === key;
}

/**
 * A view filter prepared once for a property (design section 7): the value decoded, its text folded, a formula or
 * rollup's text and date readings both made, and a `contains` needle built, so each row does only its own work. Views
 * aren't metered. Results equal `filterMatches` for every cell. Throws `RangeError` when the filter names another
 * property or an unknown operator.
 */
export function prepareFilter(filter: FilterSpec, property: Property, context: DateContext): PreparedFilter {
  if (filter.propertyId !== property.id) throw new RangeError("the filter is for another property");
  if (!OPERATORS.has(filter.operator)) throw new RangeError(`unknown filter operator ${String(filter.operator)}`);
  const type: FilterPropertyType = property.type;
  const operator = filter.operator;
  if (operator === "isEmpty") return (cell) => answer(isBlankCell(cell));
  if (operator === "isNotEmpty") return (cell) => answer(!isBlankCell(cell));
  const wanted = decode(type, filter.value);
  if (wanted === null) return () => UNDECODABLE;

  const equalsWanted = prepareEquals(wanted, context);
  const find = typeof wanted === "string" && wanted !== "" ? prepareFindFolded(wanted) : null;
  const computed = type === "formula" || type === "rollup";
  // A formula or rollup's string value is read per row as a date or as text, so both readings are made now.
  const wantedDate = computed && typeof wanted === "string" ? decodeDate(wanted) : null;

  /** `matchValue`, with Text compared through the prepared key and needle. */
  const matchPrepared = (value: Value, target: Value): boolean => {
    if (typeof target !== "string") return matchValue(operator, value, target, context);
    if (operator === "equals") return equalsWanted(value);
    if (operator === "notEquals") return !equalsWanted(value);
    return operator === "contains" && find !== null && find(value as string) > 0;
  };

  return (cell) => {
    if (cell.kind === "items") {
      const has = cell.ids.includes(wanted as string);
      if (operator === "equals" || operator === "contains") return answer(has);
      return answer(operator === "notEquals" && !has);
    }
    if (isBlankCell(cell)) return NO_MATCH;
    if (cell.kind === "option") {
      if (operator === "equals") return answer(cell.id === wanted);
      return answer(operator === "notEquals" && cell.id !== wanted);
    }
    const value = cell.value;
    if (computed) {
      // A formula or rollup's filter value decodes only to a Number, Logical or Text, all of which a List item can equal.
      if (typeof value === "object" && value.t === "list") {
        const any = value.items.some(equalsWanted);
        if (operator === "equals" || operator === "contains") return answer(any);
        return answer(operator === "notEquals" && !any);
      }
      if (isDateCell(value) && typeof wanted === "string") {
        return wantedDate === null ? NO_MATCH : answer(operator !== "contains" && matchValue(operator, value, wantedDate, context));
      }
      return kindOf(value) === kindOf(wanted) ? answer(matchPrepared(value, wanted)) : NO_MATCH;
    }
    const isDateType = typeof wanted === "object";
    if (isDateType ? !isDateCell(value) : kindOf(value) !== kindOf(wanted)) return NO_MATCH;
    if (type === "date" && operator === "contains") return NO_MATCH;
    return answer(matchPrepared(value, wanted));
  };
}
