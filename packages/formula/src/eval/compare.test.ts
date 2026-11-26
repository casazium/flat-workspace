import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { FUNCTIONS } from "../registry.ts";
import { rng } from "../testing.ts";
import { AGGREGATE_FUNCTIONS, has, rollup, type AggregateArg, type RollupKind } from "./aggregates.ts";
import { compareCodePoints, compareSortKeys, compareValues, groupRows, sortRows, type CompareOp, type SortRow } from "./compare.ts";
import { filterMatches, type FilterCell, type FilterOperator, type FilterPropertyType } from "./filter.ts";
import { ERROR_CODES } from "../tree.ts";
import { DATE_EMPTY, EMPTY, errorValue, MAX_LIST_ITEMS, type Value } from "./value.ts";
import { createZoneContext, type ZoneContext, type ZoneData } from "./zone.ts";

type Vectors = {
  zones: Record<string, ZoneData>;
  compare: [string, CompareOp, Value, Value, Value][];
  sort: [string, [string, Value][], boolean, string[]][];
  group: [string, [string, Value][], boolean, [Value, string[]][]][];
  filter: [string, FilterPropertyType, FilterOperator, unknown, FilterCell, { match: boolean; warning?: string }][];
  aggregate: [string, [Value, boolean][], Value][];
  rollup: [RollupKind, Value[], boolean, Value][];
  has: [Value, Value, Value][];
};
const vectors = JSON.parse(readFileSync(new URL("../../fixtures/compare-vectors.json", import.meta.url), "utf8")) as Vectors;
const zones = Object.fromEntries(Object.entries(vectors.zones).map(([key, zone]) => [key, createZoneContext(zone, 0)])) as Record<string, ZoneContext>;
const utc = zones.UTC!;
const show = (value: unknown) => JSON.stringify(value);
const rows = (pairs: [string, Value][]): SortRow[] => pairs.map(([rowId, value]) => ({ rowId, value }));
const args = (pairs: [Value, boolean][]): AggregateArg[] => pairs.map(([value, referenceLike]) => ({ value, referenceLike }));

type Api = {
  compareValues: typeof compareValues;
  sortRows: typeof sortRows;
  groupRows: typeof groupRows;
  filterMatches: typeof filterMatches;
  aggregates: typeof AGGREGATE_FUNCTIONS;
  rollup: typeof rollup;
  has: typeof has;
};
const FILES = ["work", "calendar", "number", "value", "convert", "unicode", "functions-text", "compare", "filter", "aggregates"];
const read = (file: string) => readFileSync(new URL(`./${file}.ts`, import.meta.url), "utf8");
const table = readFileSync(new URL("./unicode-v1.json", import.meta.url), "utf8");
const errorCodes = `const ERROR_CODES = ${JSON.stringify(ERROR_CODES)};`;

function load(file: string, from: string, to: string): Api {
  const parts = FILES.map((name) => {
    const text = read(name);
    if (name === file) expect(text).toContain(from);
    return stripTypeScriptTypes(name === file ? text.replace(from, to) : text).replace(/^import [\s\S]*?;$/gm, "").replace(/^export /gm, "");
  });
  return new Function(`const UNICODE_TABLE = ${table};\n${errorCodes}\n${parts.join("\n")}\nreturn { compareValues, sortRows, groupRows, filterMatches, aggregates: AGGREGATE_FUNCTIONS, rollup, has };`)() as Api;
}

function failures(api: Api): number {
  let count = 0;
  const check = (compute: () => unknown, want: unknown) => {
    try {
      if (show(compute()) !== show(want)) count++;
    } catch {
      count++;
    }
  };
  for (const [zone, op, a, b, want] of vectors.compare) check(() => api.compareValues(op, a, b, zones[zone]!), want);
  for (const [zone, pairs, descending, want] of vectors.sort) check(() => api.sortRows(rows(pairs), descending, zones[zone]!), want);
  for (const [zone, pairs, descending, want] of vectors.group) check(() => api.groupRows(rows(pairs), descending, zones[zone]!).map((g) => [g.label, g.rowIds]), want);
  for (const [zone, type, op, raw, cell, want] of vectors.filter) check(() => api.filterMatches(type, op, raw, cell, zones[zone]!), want);
  for (const [name, pairs, want] of vectors.aggregate) check(() => api.aggregates.get(name)!(args(pairs), utc), want);
  for (const [kind, values, dated, want] of vectors.rollup) check(() => api.rollup(kind, values, dated, utc), want);
  for (const [list, x, want] of vectors.has) check(() => api.has(list, x, utc), want);
  return count;
}

const MUTANTS: [string, string, string, string][] = [
  ["code points compare as UTF-16 units", "compare", "if (xSurrogate !== ySurrogate) return xSurrogate ? 1 : -1;", ""],
  ["Empty equals zero", "compare", "if (op === \"=\") return blankA && blankB;", "if (op === \"=\") return blankA === blankB || a === 0 || b === 0;"],
  ["an ordered comparison with Empty is TRUE", "compare", "    return false;\n  }\n  const equality", "    return true;\n  }\n  const equality"],
  ["an Error loses to Empty", "compare", "if (isError(a)) return a;\n  if (isError(b)) return b;\n  for (const side", "for (const side"],
  ["Text compares without folding", "compare", "order = sign(compareCodePoints(foldKey(a, context.chargeComplex), foldKey(b, context.chargeComplex)))", "order = sign(compareCodePoints(a, b))"],
  ["Numbers compare without canon", "compare", "order = sign(canon(a) - canon(b));", "order = sign(a - b);"],
  ["a Date equals a DateTime", "compare", "if (a.t !== b.t && equality) return op === \"<>\";", ""],
  ["Dates of one type compare by instant", "compare", "a.t === \"date\" && b.t === \"date\" ? sign(a.days - b.days) :", ""],
  ["Lists ignore length", "compare", "return (a.items.length === b.items.length) === (op === \"=\");", "return op === \"=\";"],
  ["a List compares with a scalar", "compare", "if (!(listA && listB)) return op === \"<>\";", "if (!(listA && listB)) return op === \"=\";"],
  ["mixed types order", "compare", "    if (equality) return op === \"<>\";\n    return errorValue(\"#VALUE!\");", "    if (equality) return op === \"<>\";\n    return false;"],
  ["Text sorts before Numbers", "compare", "if (typeof value === \"number\") return 0;\n  if (typeof value === \"string\") return 1;", "if (typeof value === \"number\") return 1;\n  if (typeof value === \"string\") return 0;"],
  ["a DateTime sorts before its Date", "compare", "if (p.t !== q.t) return p.t === \"date\" ? -1 : 1;", "if (p.t !== q.t) return p.t === \"date\" ? 1 : -1;"],
  ["same-instant Dates keep input order", "compare", "return p.t === \"date\" ? sign(p.days - (q as DateValue).days) : 0;", "return 0;"],
  ["a longer List sorts first", "compare", "return sign(p.items.length - q.items.length);", "return sign(q.items.length - p.items.length);"],
  ["Errors sort alphabetically", "compare", "return ERROR_CODES.indexOf(p.code) - ERROR_CODES.indexOf(q.code);", "return p.code < q.code ? -1 : p.code > q.code ? 1 : 0;"],
  ["blanks sort first descending", "compare", "if (a.blank !== b.blank) return a.blank ? 1 : -1;", "if (a.blank !== b.blank) return (a.blank ? 1 : -1) * (descending ? -1 : 1);"],
  ["descending reverses the row-id tie", "compare", "return a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0;", "return (a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0) * (descending ? -1 : 1);"],
  ["groups split on case", "compare", "!isBlank(value) && compareSortKeys(last.label, value, context) === 0", "!isBlank(value) && show(last.label) === show(value)"],
  ["notEquals matches a blank", "filter", "if (blank) return NO_MATCH;", ""],
  ["items notEquals misses an empty row", "filter", "return result(operator === \"notEquals\" && !has);", "return result(operator === \"notEquals\" && !has && cell.ids.length > 0);"],
  ["a stale option matches", "filter", "cell.id === null || !cell.live", "cell.id === null"],
  ["Text that looks like a number decodes", "filter", "return typeof raw === \"number\" && Number.isFinite(raw) ? raw : null;", "return typeof raw === \"number\" ? raw : Number(raw);"],
  ["empty contains matches all", "filter", "wanted !== \"\" && ", ""],
  ["contains doesn't fold", "filter", "findFolded(wanted, cell as string) > 0", "(cell as string).includes(wanted)"],
  ["a Date filter compares the instant", "filter", "(wanted as DateValue | DateTimeValue).t === \"date\" ? toDateOnly(date, context) : date", "date"],
  ["a formula date ignores the date rule", "filter", "if (isDateCell(value) && typeof wanted === \"string\") {", "if (false) {"],
  ["a List result is a mismatch", "filter", "if (typeof value === \"object\" && value.t === \"list\") {", "if (false) {"],
  ["a List hides its Error", "compare", "if (error !== undefined) return error as ErrorValue;", ""],
  ["DB.HAS treats \"\" as an item", "aggregates", ": isBlank(list) ? [] : [list as Scalar]", ": isEmpty(list) ? [] : [list as Scalar]"],
  ["an invalid day decodes", "filter", "day > daysInMonth(year, month)) return null;\n  const days", "day > 31) return null;\n  const days"],
  ["instants ignore the offset", "filter", "+ millis - offset;", "+ millis;"],
  ["a reference-like Text is a type error", "aggregates", "else if (isBlank(value) || referenceLike) continue;", "else if (isBlank(value)) continue;"],
  ["a computed Logical is skipped", "aggregates", "else if (typeof value === \"boolean\") numbers.push(value ? 1 : 0);", "else if (typeof value === \"boolean\") continue;"],
  ["SUM drops an overflow", "aggregates", "return numberResult(total);\n}\n\nfunction product", "return Number.isFinite(total) ? total : 0;\n}\n\nfunction product"],
  ["SUM adds in binary", "aggregates", "total = chargedAdd(total, n, context);", "total = total + n;"],
  ["AVERAGE of nothing is 0", "aggregates", "if (numbers.length === 0) return errorValue(\"#DIV/0!\");\n  const total", "if (numbers.length === 0) return 0;\n  const total"],
  ["an even MEDIAN takes the upper middle", "aggregates", "return numberResult(chargedAdd(sorted[middle - 1]! / 2, sorted[middle]! / 2, context));", "return numberResult(sorted[middle]!);"],
  ["MIN keeps the last of a tie", "aggregates", "if (largest ? order > 0 : order < 0) best = candidate;", "if (largest ? order >= 0 : order <= 0) best = candidate;"],
  ["MIN mixes Numbers and dates", "aggregates", "if (sawNumber && sawDate) return errorValue(\"#VALUE!\");", ""],
  ["MIN of nothing drops the tag", "aggregates", "return tagged ? DATE_EMPTY : EMPTY;", "return EMPTY;"],
  ["COUNTA counts \"\"", "aggregates", "counter((value) => !isBlank(value))", "counter((value) => !(typeof value === \"object\" && value.t === \"empty\"))"],
  ["DB.HAS treats Empty as an item", "aggregates", ": isBlank(list) ? [] : [list as Scalar]", ": [list as Scalar]"],
  ["DB.HAS accepts a List x", "aggregates", "if (typeof x === \"object\" && x.t === \"list\") return x.items.find(isError) ?? errorValue(\"#VALUE!\");", ""],
  ["DB.HAS hides an Error in a List x", "aggregates", "return x.items.find(isError) ?? errorValue(\"#VALUE!\");", "return errorValue(\"#VALUE!\");"],
  ["the right List's Error wins", "compare", "for (const side of [a, b]) {", "for (const side of [b, a]) {"],
  ["contains searches unnormalized text", "functions-text", "const found = search(nfc(needle, UNCHARGED), nfc(text, UNCHARGED), 1, NO_FUEL);", "const found = search(nfc(needle, UNCHARGED), text, 1, NO_FUEL);"],
  ["a formula mismatch matches notEquals", "filter", "return kindOf(value) === kindOf(wanted) ? result(matchValue(operator, value, wanted, context)) : NO_MATCH;", "return result(matchValue(operator, value, wanted, context));"],
  ["showAll keeps an Error", "aggregates", "    const error = firstItemError(items);\n    if (error !== undefined) return error;\n    const list", "    const list"],
  ["a date-targeted rollup drops the tag", "aggregates", "return dateTargeted && isEmpty(value) ? DATE_EMPTY : value;", "return value;"],
];

describe("comparison, sort, group, filter, aggregates and rollups", () => {
  describe("positive", () => {
    it.each(vectors.compare.map((c) => [c[0], show(c[2]), c[1], show(c[3]), show(c[4]), c] as const))("[%s] %s %s %s is %s", (_z, _a, _op, _b, _want, c) => {
      expect(compareValues(c[1], c[2], c[3], zones[c[0]]!)).toStrictEqual(c[4]);
    });
    it.each(vectors.sort.map((c, i) => [i, c] as const))("sort case %i", (_i, c) => {
      expect(sortRows(rows(c[1]), c[2], zones[c[0]]!)).toEqual(c[3]);
    });
    it.each(vectors.group.map((c, i) => [i, c] as const))("group case %i", (_i, c) => {
      expect(groupRows(rows(c[1]), c[2], zones[c[0]]!).map((g) => [g.label, g.rowIds])).toStrictEqual(c[3]);
    });
    it.each(vectors.filter.map((c) => [c[0], c[1], c[2], show(c[3]), show(c[4]), show(c[5]), c] as const))("[%s] %s %s %s on %s is %s", (_z, _t, _op, _raw, _cell, _want, c) => {
      expect(filterMatches(c[1], c[2], c[3], c[4], zones[c[0]]!)).toStrictEqual(c[5]);
    });
    it.each(vectors.aggregate.map((c) => [c[0], show(c[1]), show(c[2]), c] as const))("%s%s is %s", (_name, _args, _want, c) => {
      expect(AGGREGATE_FUNCTIONS.get(c[0])!(args(c[1]), utc)).toStrictEqual(c[2]);
    });
    it.each(vectors.rollup.map((c) => [c[0], show(c[1]), c[2], show(c[3]), c] as const))("rollup %s of %s (dated %s) is %s", (_k, _v, _d, _want, c) => {
      expect(rollup(c[0], c[1], c[2], utc)).toStrictEqual(c[3]);
    });
    it.each(vectors.has.map((c) => [show(c[0]), show(c[1]), show(c[2]), c] as const))("DB.HAS(%s; %s) is %s", (_l, _x, _want, c) => {
      expect(has(c[0], c[1], utc)).toStrictEqual(c[2]);
    });

    it("the sort comparator is antisymmetric and the fixtures are complete", () => {
      const pool: Value[] = [1, 2, "a", "B", true, false, EMPTY, "", { t: "date", days: 1 }, { t: "datetime", ms: 86_400_000 }, errorValue("#N/A"), errorValue("#NUM!"), { t: "list", items: [1] }, { t: "list", items: [1, 2] }];
      for (const a of pool) for (const b of pool) expect(Math.sign(compareSortKeys(a, b, utc)), `${show(a)} vs ${show(b)}`).toBe(-Math.sign(compareSortKeys(b, a, utc)) || 0);
      const input = pool.map((value, i) => ({ rowId: `r${i}`, value }));
      const forward = sortRows(input, false, utc);
      const backward = sortRows([...input].reverse(), false, utc);
      expect(backward).toEqual(forward);
      for (const [group, minimum] of [["compare", 87], ["sort", 21], ["group", 8], ["filter", 205], ["aggregate", 63], ["rollup", 19], ["has", 25]] as const) expect(vectors[group].length, group).toBeGreaterThanOrEqual(minimum);
    });

    it("implements exactly the registry's aggregate category", () => {
      const names = [...FUNCTIONS.values()].filter((f) => f.category === "aggregate").map((f) => f.name).sort();
      expect([...AGGREGATE_FUNCTIONS.keys()].sort()).toEqual(names);
    });

    it("compares code points like an independent reference", () => {
      const next = rng(61);
      const pick = () => String.fromCodePoint([0x41, 0x7a, 0xe9, 0xfff0, 0xffff, 0xe000, 0x10000, 0x1f600, 0x10fffe, 0x10ffff, 0xd7ff][next(11)]!);
      for (let i = 0; i < 20_000; i++) {
        const a = Array.from({ length: next(4) }, pick).join("");
        const b = Array.from({ length: next(4) }, pick).join("");
        const reference = Math.sign(
          (() => {
            const x = [...a].map((c) => c.codePointAt(0)!);
            const y = [...b].map((c) => c.codePointAt(0)!);
            for (let k = 0; k < Math.min(x.length, y.length); k++) if (x[k] !== y[k]) return x[k]! - y[k]!;
            return x.length - y.length;
          })(),
        );
        expect(Math.sign(compareCodePoints(a, b)), `${show(a)} ${show(b)}`).toBe(reference);
      }
    });

    it("operators are consistent: = agrees with <=and>= within one type, and < is the reverse of >", () => {
      const values: Value[] = [0, 1, 0.3, 0.30000000000000004, -2, "a", "A", "b", "", true, false, { t: "date", days: 1 }, { t: "date", days: 2 }, { t: "datetime", ms: 86_400_000 }, EMPTY];
      for (const a of values) {
        for (const b of values) {
          const less = compareValues("<", a, b, utc);
          const greater = compareValues(">", b, a, utc);
          expect(show(less), `${show(a)} < ${show(b)}`).toBe(show(greater));
          expect(compareValues("<>", a, b, utc), `${show(a)} <> ${show(b)}`).toBe(!compareValues("=", a, b, utc));
          const lessOrEqual = compareValues("<=", a, b, utc);
          const sameKind = typeof a === typeof b && (typeof a !== "object" || a.t === (b as { t: string }).t);
          if (typeof less === "boolean" && typeof lessOrEqual === "boolean" && sameKind && a !== "" && b !== "" && a !== EMPTY && b !== EMPTY) {
            expect(lessOrEqual, `${show(a)} <= ${show(b)}`).toBe(less || compareValues("=", a, b, utc) === true);
            expect(compareValues(">=", b, a, utc), `${show(b)} >= ${show(a)}`).toBe(lessOrEqual);
          }
        }
      }
    });
  });

  describe("negative", () => {
    it.each(MUTANTS)("the vectors catch this mutant: %s", (_name, file, from, to) => {
      expect(failures(load(file, from, to))).toBeGreaterThan(0);
    });

    it("the unmodified source passes the same check", () => {
      expect(failures(load("compare", "compareValues", "compareValues"))).toBe(0);
    });

    it("never uses a platform comparison, locale or banned math function", () => {
      for (const file of ["compare", "filter", "aggregates"]) {
        const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
        expect(code, file).not.toMatch(/localeCompare|toLowerCase|toUpperCase|\.normalize\(|\bIntl\b|\bnew Date\b|Math\.(pow|exp|log|expm1|cbrt|hypot)|\*\*/);
      }
    });

    it("a non-finite number never decodes", () => {
      expect(filterMatches("number", "equals", Infinity, { kind: "value", value: 5 }, utc)).toStrictEqual({ match: false, warning: "undecodable" });
      expect(filterMatches("formula", "equals", Number.NaN, { kind: "value", value: 5 }, utc)).toStrictEqual({ match: false, warning: "undecodable" });
    });

    it("a filter value of the wrong shape matches nothing and warns, for every type", () => {
      const types: FilterPropertyType[] = ["text", "url", "number", "checkbox", "select", "multiSelect", "person", "relation", "date", "formula", "rollup"];
      for (const type of types) {
        const cell: FilterCell = type === "select" ? { kind: "option", id: "a", live: true } : type === "multiSelect" || type === "person" || type === "relation" ? { kind: "items", ids: ["a"] } : { kind: "value", value: "a" };
        expect(filterMatches(type, "equals", { nested: true }, cell, utc), type).toStrictEqual({ match: false, warning: "undecodable" });
      }
    });
  });

  describe("edge cases", () => {
    it("charges MEDIAN's sort per value by a quarter of the bit length of n, and nothing for no values", () => {
      const charged = (n: number) => {
        const units: Record<string, number> = {};
        const value = AGGREGATE_FUNCTIONS.get("MEDIAN")!(args([[{ t: "list", items: Array.from({ length: n }, (_, i) => n - i) }, true]]), { ...utc, charge: (kind, count) => void (units[kind] = (units[kind] ?? 0) + count) });
        return { value, sortStep: units.sortStep ?? 0 };
      };
      expect(charged(0)).toEqual({ value: errorValue("#DIV/0!"), sortStep: 0 });
      expect(charged(1)).toEqual({ value: 1, sortStep: 1 });
      expect(charged(15).sortStep).toBe(15);
      expect(charged(16).sortStep).toBe(32);
      expect(charged(4095).sortStep).toBe(3 * 4095);
      expect(charged(4096).sortStep).toBe(4 * 4096);
      expect(charged(MAX_LIST_ITEMS)).toEqual({ value: 5000.5, sortStep: 4 * MAX_LIST_ITEMS });
    });

    it("sorts and groups a large set in a stable, total order", () => {
      const next = rng(62);
      const values: Value[] = [1, 2, "a", "B", true, false, EMPTY, "", { t: "date", days: next(10) }, errorValue("#N/A"), { t: "list", items: [1] }];
      const input = Array.from({ length: 5000 }, (_, i) => ({ rowId: `r${String(i).padStart(5, "0")}`, value: values[next(values.length)]! }));
      const ascending = sortRows(input, false, utc);
      const shuffled = sortRows([...input].reverse(), false, utc);
      expect(shuffled).toEqual(ascending);
      const byId = new Map(input.map((row) => [row.rowId, row.value]));
      for (let i = 1; i < ascending.length; i++) {
        const before = byId.get(ascending[i - 1]!)!;
        const after = byId.get(ascending[i]!)!;
        const blankBefore = before === "" || (typeof before === "object" && before.t === "empty");
        const blankAfter = after === "" || (typeof after === "object" && after.t === "empty");
        if (!blankBefore && !blankAfter) expect(compareSortKeys(before, after, utc)).toBeLessThanOrEqual(0);
        if (blankBefore) expect(blankAfter).toBe(true);
      }
      expect(groupRows(input, false, utc).reduce((sum, group) => sum + group.rowIds.length, 0)).toBe(5000);
    });

    it("a rollup over the list limit is an Error, never truncated", () => {
      const values = Array.from({ length: MAX_LIST_ITEMS + 1 }, (_, i) => i);
      expect(rollup("showAll", values, false, utc)).toStrictEqual(errorValue("#VALUE!", "list-limit"));
      expect(rollup("count", values, false, utc)).toBe(MAX_LIST_ITEMS + 1);
    });

    it("aggregates keep an Error's reason, and COUNT never propagates", () => {
      const reasoned = errorValue("#REF!", "deleted");
      expect(AGGREGATE_FUNCTIONS.get("SUM")!([{ value: reasoned, referenceLike: true }], utc)).toBe(reasoned);
      expect(AGGREGATE_FUNCTIONS.get("COUNT")!([{ value: reasoned, referenceLike: true }], utc)).toBe(0);
      expect(compareValues("=", reasoned, 1, utc)).toBe(reasoned);
    });

    it("never returns negative zero", () => {
      for (const value of [AGGREGATE_FUNCTIONS.get("PRODUCT")!([{ value: -0, referenceLike: false }], utc), AGGREGATE_FUNCTIONS.get("SUM")!([{ value: -0, referenceLike: false }], utc), AGGREGATE_FUNCTIONS.get("MEDIAN")!([{ value: -0, referenceLike: false }], utc)]) {
        expect(Object.is(value, -0)).toBe(false);
      }
    });

    it("MIN and MAX of a date-tagged blank alone stay tagged", () => {
      expect(AGGREGATE_FUNCTIONS.get("MAX")!([{ value: DATE_EMPTY, referenceLike: true }], utc)).toBe(DATE_EMPTY);
    });

    it("leaves no state between calls", () => {
      expect(failures(load("compare", "compareValues", "compareValues"))).toBe(0);
      expect(failures(load("compare", "compareValues", "compareValues"))).toBe(0);
    });
  });
});
