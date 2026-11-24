import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { FUNCTIONS } from "../registry.ts";
import { rng } from "../testing.ts";
import { daysFromCivil, daysInMonth, MAX_DAY, MIN_DAY, civilFromDays } from "./calendar.ts";
import { toWhole } from "./convert.ts";
import { DATE_FUNCTIONS } from "./functions-date.ts";
import { LAZY_FUNCTIONS, LOGIC_FUNCTIONS } from "./functions-logic.ts";
import { arithmetic } from "./operators.ts";
import { DATE_EMPTY, EMPTY, errorValue, type Value } from "./value.ts";
import { resetWork, WORK } from "./work.ts";
import { createZoneContext, MAX_ZONE_OFFSET_SEC, MAX_ZONE_TRANSITIONS, MIN_TRANSITION_SPACING_MS, type ZoneContext, type ZoneData } from "./zone.ts";

type Vectors = {
  zones: Record<string, ZoneData>;
  nowUtcMs: number;
  dates: [string, string, Value[], Value][];
  eager: [string, Value[], Value][];
  lazy: [string, Value[], Value][];
};
const vectors = JSON.parse(readFileSync(new URL("../../fixtures/date-logic-vectors.json", import.meta.url), "utf8")) as Vectors;
const zones = Object.fromEntries(Object.entries(vectors.zones).map(([key, zone]) => [key, createZoneContext(zone, vectors.nowUtcMs)])) as Record<string, ZoneContext>;
const show = (value: unknown) => JSON.stringify(value);
const utc = zones.UTC!;

type Api = {
  dates: typeof DATE_FUNCTIONS;
  eager: typeof LOGIC_FUNCTIONS;
  lazy: typeof LAZY_FUNCTIONS;
  createZoneContext: typeof createZoneContext;
};
const FILES = ["work", "calendar", "number", "value", "convert", "zone", "functions-date", "functions-logic"];
const read = (file: string) => readFileSync(new URL(`./${file}.ts`, import.meta.url), "utf8");

function load(file: string, from: string, to: string): Api {
  const parts = FILES.map((name) => {
    const text = read(name);
    if (name === file) expect(text).toContain(from);
    return stripTypeScriptTypes(name === file ? text.replace(from, to) : text).replace(/^import [\s\S]*?;$/gm, "").replace(/^export /gm, "");
  });
  return new Function(`${parts.join("\n")}\nreturn { dates: DATE_FUNCTIONS, eager: LOGIC_FUNCTIONS, lazy: LAZY_FUNCTIONS, createZoneContext };`)() as Api;
}

function failures(api: Api): number {
  const contexts = Object.fromEntries(Object.entries(vectors.zones).map(([key, zone]) => [key, api.createZoneContext(zone, vectors.nowUtcMs)]));
  let count = 0;
  const compare = (compute: () => unknown, want: unknown) => {
    try {
      if (show(compute()) !== show(want)) count++;
    } catch {
      count++;
    }
  };
  for (const [zone, name, args, want] of vectors.dates) compare(() => api.dates.get(name)!(args, contexts[zone]!), want);
  for (const [name, args, want] of vectors.eager) compare(() => api.eager.get(name)!(args), want);
  for (const [name, args, want] of vectors.lazy) compare(() => api.lazy.get(name)!(args.map((arg) => () => arg)), want);
  return count;
}

const MUTANTS: [string, string, string, string][] = [
  ["a transition applies one millisecond late", "zone", "if (times[middle]! <= ms) low = middle + 1;", "if (times[middle]! < ms) low = middle + 1;"],
  ["a skipped time keeps its offset", "zone", "if (start < next) next = start;", ""],
  ["a repeated time uses the later instant", "zone", "for (let i = indexAt(localMs - maxOffset * 1000); i <= times.length; i++) {", "for (let i = indexAt(localMs); i <= times.length; i++) {"],
  ["Empty loses to a type error", "functions-date", "for (let i = 0; i < args.length; i++) if (kinds[i] !== \"count\" && isEmpty(args[i]!)) return DATE_EMPTY;", ""],
  ["a count's Empty blanks the result", "functions-date", "if (kinds[i] !== \"count\" && isEmpty(args[i]!))", "if (isEmpty(args[i]!))"],
  ["an Error loses to Empty", "functions-date", "for (const arg of args) if (isError(arg)) return arg;\n  for (let i", "for (let i"],
  ["local days ignore the zone", "functions-date", "const days = Math.floor(localMs(value.ms, context) / MS_PER_DAY);\n  return days < MIN_DAY", "const days = Math.floor(value.ms / MS_PER_DAY);\n  return days < MIN_DAY"],
  ["local days skip the range check", "functions-date", "return days < MIN_DAY || days > MAX_DAY ? outOfRange() : days;", "return days;"],
  ["day results skip the range check", "functions-date", "(days < MIN_DAY || days > MAX_DAY ? outOfRange() : { t: \"date\", days })", "({ t: \"date\", days })"],
  ["a clock part of a Date isn't 0", "functions-date", "if (date.t === \"date\") return 0;", "if (date.t === \"date\") return 1;"],
  ["hours wrap at 12", "functions-date", "[\"HOUR\", clockPart(3_600_000, 24)]", "[\"HOUR\", clockPart(3_600_000, 12)]"],
  ["WEEKDAY type 2 starts on Sunday", "functions-date", "if (type === 2) return positiveModulo(sundayBased - 1, 7) + 1;", "if (type === 2) return sundayBased + 1;"],
  ["WEEKDAY type 3 is one-based", "functions-date", "if (type === 3) return positiveModulo(sundayBased - 1, 7);", "if (type === 3) return positiveModulo(sundayBased - 1, 7) + 1;"],
  ["WEEKDAY accepts 18", "functions-date", "type <= 17", "type <= 18"],
  ["ISO weeks start on Sunday", "functions-date", "days - positiveModulo(days + 3, 7) + 3", "days - positiveModulo(days + 4, 7) + 3"],
  ["EDATE doesn't clamp", "functions-date", "toMonthEnd ? last : Math.min(day, last)", "toMonthEnd ? last : day"],
  ["EOMONTH keeps the day", "functions-date", "toMonthEnd ? last : Math.min(day, last)", "Math.min(day, last)"],
  ["huge month shifts aren't refused", "functions-date", "if (Math.abs(n) > MAX_MONTH_SHIFT) return outOfRange();", "if (Math.abs(n) > 1) return outOfRange();"],
  ["DATEVALUE accepts an invalid day", "functions-date", "day > daysInMonth(year, month)", "day > 31"],
  ["DATEVALUE accepts hour 24", "functions-date", "if (hour > 23 ||", "if (hour > 24 ||"],
  ["DATEVALUE accepts second 60", "functions-date", "second > 59) return wrongType();\n  const written", "second > 60) return wrongType();\n  const written"],
  ["DATEVALUE accepts an offset past 18 hours", "functions-date", "if (Math.abs(offsetSeconds) > 18 * 3600) return wrongType();", ""],
  ["DATEVALUE ignores the offset's sign", "functions-date", "(offsetText.startsWith(\"-\") ? -1 : 1)", "1"],
  ["DATEVALUE treats no offset as UTC", "functions-date", "if (offsetText === undefined) return dayResult(written);", ""],
  ["DAYS has its arguments reversed", "functions-date", "return typeof first === \"number\" ? last - first : first;", "return typeof first === \"number\" ? first - last : first;"],
  ["DB.DATETIME skips the local range", "functions-date", "if (local < BigInt(MIN_DAY) * BigInt(MS_PER_DAY) || local >= BigInt(MAX_DAY + 1) * BigInt(MS_PER_DAY)) return outOfRange();", ""],
  ["DB.DATETIME skips the instant range", "functions-date", "return ms < MIN_INSTANT || ms > MAX_INSTANT ? outOfRange() : { t: \"datetime\", ms };", "return { t: \"datetime\", ms };"],
  ["TODAY is the UTC date", "functions-date", "localDay({ t: \"datetime\", ms: context.nowUtcMs }, context)", "Math.floor(context.nowUtcMs / MS_PER_DAY)"],
  ["whole numbers round", "convert", "Math.trunc(snap(n))", "Math.round(snap(n))"],
  ["whole numbers skip snap", "convert", "Math.trunc(snap(n))", "Math.trunc(n)"],
  ["a conversion error beats an Error", "functions-logic", "for (const arg of args) if (isError(arg)) return arg;\n  const out", "const out"],
  ["XOR means exactly one", "functions-logic", "values.filter(Boolean).length % 2 === 1", "values.filter(Boolean).length === 1"],
  ["AND means any", "functions-logic", "values.every(Boolean)", "values.some(Boolean)"],
  ["ISERR includes N/A", "functions-logic", "isError(value) && value.code !== \"#N/A\"", "isError(value)"],
  ["ISNONTEXT misses Errors", "functions-logic", "!isText(value)", "!isText(value) && !isError(value)"],
  ["IF's missing else is Empty", "functions-logic", "return args.length > 2 ? args[2]!() : false;", "return args.length > 2 ? args[2]!() : EMPTY;"],
  ["CHOOSE accepts one past the end", "functions-logic", "index >= args.length", "index > args.length"],
  ["CHOOSE accepts zero", "functions-logic", "index < 1 ||", "index < 0 ||"],
  ["IFNA catches every Error", "functions-logic", "return isError(value) && value.code === \"#N/A\" ? args[1]!() : value;", "return isError(value) ? args[1]!() : value;"],
];

describe("dates, zones, logic and information", () => {
  describe("positive", () => {
    it.each(vectors.dates.map((c) => [c[0], c[1], show(c[2]), show(c[3]), c] as const))("[%s] %s%s is %s", (_zone, _name, _args, _want, c) => {
      expect(DATE_FUNCTIONS.get(c[1])!(c[2], zones[c[0]]!)).toStrictEqual(c[3]);
    });
    it.each(vectors.eager.map((c) => [c[0], show(c[1]), show(c[2]), c] as const))("%s%s is %s", (_name, _args, _want, c) => {
      expect(LOGIC_FUNCTIONS.get(c[0])!(c[1])).toStrictEqual(c[2]);
    });
    it.each(vectors.lazy.map((c) => [c[0], show(c[1]), show(c[2]), c] as const))("%s%s is %s", (_name, _args, _want, c) => {
      expect(LAZY_FUNCTIONS.get(c[0])!(c[1].map((arg) => () => arg))).toStrictEqual(c[2]);
    });

    it("implements exactly the registry's date, logic and information functions", () => {
      const names = (categories: string[]) => [...FUNCTIONS.values()].filter((f) => categories.includes(f.category)).map((f) => f.name);
      const dateNames = [...names(["date"]), "DB.DATEONLY", "DB.DATETIME"].sort();
      expect([...DATE_FUNCTIONS.keys()].sort()).toEqual(dateNames);
      expect([...LOGIC_FUNCTIONS.keys(), ...LAZY_FUNCTIONS.keys()].sort()).toEqual(names(["logic", "information"]).sort());
    });

    it("the calendar's two directions agree with the platform on every day", () => {
      const date = new Date(0);
      for (let days = MIN_DAY; days <= MAX_DAY; days++) {
        const civil = civilFromDays(days);
        if (daysFromCivil(civil.year, civil.month, civil.day) !== days) throw new Error(`calendar differs at ${days}`);
        date.setTime(Date.UTC(2000, civil.month, 0));
        date.setUTCFullYear(civil.year, civil.month, 0);
        if (daysInMonth(civil.year, civil.month) !== date.getUTCDate()) throw new Error(`month length differs at ${days}`);
      }
    });

    it("resolves local times like a brute-force scan of every interval", () => {
      const next = rng(51);
      for (const [key, data] of Object.entries(vectors.zones)) {
        const zone = zones[key]!;
        const edges = data.transitions.map((t) => t.atUtcMs);
        const offsets = [data.initialOffsetSec, ...data.transitions.map((t) => t.offsetSec)];
        const brute = (local: number) => {
          for (let i = 0; i < offsets.length; i++) {
            const start = i === 0 ? -Infinity : edges[i - 1]!;
            const end = i === edges.length ? Infinity : edges[i]!;
            const instant = local - offsets[i]! * 1000;
            if (instant >= start && instant < end) return instant;
            if (start + offsets[i]! * 1000 > local) return start;
          }
          throw new Error("no interval");
        };
        for (const edge of edges.length > 0 ? edges : [0]) {
          for (let i = 0; i < 2000; i++) {
            const local = edge + (next(200_000_000) - 100_000_000) * 1000 + next(2) * 999;
            expect(zone.resolveLocal(local), `${key} ${local}`).toBe(brute(local));
          }
        }
      }
    });
  });

  describe("negative", () => {
    it("rejects zones outside the zone rules: offsets, count and spacing", () => {
      const zone = (z: Partial<ZoneData>) => () => createZoneContext({ name: "z", tzdataVersion: "t", initialOffsetSec: 0, transitions: [], ...z }, 0);
      const hourly = (count: number, gap = MIN_TRANSITION_SPACING_MS) => Array.from({ length: count }, (_, i) => ({ atUtcMs: i * gap, offsetSec: i % 2 === 0 ? 3600 : 0 }));
      expect(zone({ initialOffsetSec: MAX_ZONE_OFFSET_SEC + 1 })).toThrow(RangeError);
      expect(zone({ initialOffsetSec: -MAX_ZONE_OFFSET_SEC - 1 })).toThrow(RangeError);
      expect(zone({ initialOffsetSec: 0.5 })).toThrow(RangeError);
      expect(zone({ transitions: [{ atUtcMs: 0, offsetSec: MAX_ZONE_OFFSET_SEC + 1 }] })).toThrow(RangeError);
      expect(zone({ transitions: [{ atUtcMs: 0.5, offsetSec: 0 }] })).toThrow(RangeError);
      expect(zone({ transitions: hourly(MAX_ZONE_TRANSITIONS + 1) })).toThrow(RangeError);
      expect(zone({ transitions: hourly(2, MIN_TRANSITION_SPACING_MS - 1) })).toThrow(RangeError);
      expect(zone({ transitions: [{ atUtcMs: MIN_TRANSITION_SPACING_MS, offsetSec: 0 }, { atUtcMs: 0, offsetSec: 0 }] })).toThrow(RangeError);
    });
    it.each(MUTANTS)("the vectors catch this mutant: %s", (_name, file, from, to) => {
      expect(failures(load(file, from, to))).toBeGreaterThan(0);
    });

    it("the unmodified source passes the same check", () => {
      expect(failures(load("zone", "createZoneContext", "createZoneContext"))).toBe(0);
    });

    it("never uses a platform date, locale or banned math function", () => {
      for (const file of ["zone", "functions-date", "functions-logic"]) {
        const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
        expect(code, file).not.toMatch(/\bnew Date\b|\bDate\.|\bIntl\b|Temporal|toLocale|Math\.(pow|exp|log|expm1|cbrt|hypot)|\*\*/);
      }
    });

    it("accepts a clock exactly at either end of the range", () => {
      expect(createZoneContext(vectors.zones.UTC!, 253402300799999).nowUtcMs).toBe(253402300799999);
      expect(createZoneContext(vectors.zones.UTC!, -62135596800000).nowUtcMs).toBe(-62135596800000);
    });

    it("refuses an invalid clock", () => {
      for (const clock of [Number.NaN, 1.5, Infinity, 253402300800000, -62135596800001]) expect(() => createZoneContext(vectors.zones.UTC!, clock), String(clock)).toThrow(RangeError);
    });

    it("refuses malformed zone data", () => {
      const base = { name: "x", tzdataVersion: "t", initialOffsetSec: 0 };
      expect(() => createZoneContext({ ...base, initialOffsetSec: 0.5, transitions: [] }, 0)).toThrow(RangeError);
      expect(() => createZoneContext({ ...base, transitions: [{ atUtcMs: 1.5, offsetSec: 0 }] }, 0)).toThrow(RangeError);
      expect(() => createZoneContext({ ...base, transitions: [{ atUtcMs: 0, offsetSec: 0.5 }] }, 0)).toThrow(RangeError);
      expect(() => createZoneContext({ ...base, transitions: [{ atUtcMs: 5, offsetSec: 0 }, { atUtcMs: 5, offsetSec: 60 }] }, 0)).toThrow(RangeError);
      expect(() => createZoneContext({ ...base, transitions: [{ atUtcMs: 5, offsetSec: 0 }, { atUtcMs: 4, offsetSec: 60 }] }, 0)).toThrow(RangeError);
    });

    it("an untaken lazy branch is never evaluated", () => {
      const explode = () => {
        throw new Error("evaluated");
      };
      expect(LAZY_FUNCTIONS.get("IF")!([() => true, () => 1, explode])).toBe(1);
      expect(LAZY_FUNCTIONS.get("IF")!([() => false, explode, () => 2])).toBe(2);
      expect(LAZY_FUNCTIONS.get("IF")!([() => false, explode])).toBe(false);
      expect(LAZY_FUNCTIONS.get("IF")!([() => errorValue("#N/A"), explode, explode])).toStrictEqual(errorValue("#N/A"));
      expect(LAZY_FUNCTIONS.get("CHOOSE")!([() => 2, explode, () => 3, explode])).toBe(3);
      expect(LAZY_FUNCTIONS.get("CHOOSE")!([() => 9, explode])).toStrictEqual(errorValue("#VALUE!"));
      expect(LAZY_FUNCTIONS.get("IFERROR")!([() => 1, explode])).toBe(1);
      expect(LAZY_FUNCTIONS.get("IFNA")!([() => errorValue("#REF!"), explode])).toStrictEqual(errorValue("#REF!"));
    });
  });

  describe("edge cases", () => {
    it("accepts zones exactly at the limits", () => {
      const zone = (z: Partial<ZoneData>) => createZoneContext({ name: "z", tzdataVersion: "t", initialOffsetSec: 0, transitions: [], ...z }, 0);
      expect(zone({ initialOffsetSec: MAX_ZONE_OFFSET_SEC }).offsetSeconds(0)).toBe(MAX_ZONE_OFFSET_SEC);
      expect(zone({ initialOffsetSec: -MAX_ZONE_OFFSET_SEC }).offsetSeconds(0)).toBe(-MAX_ZONE_OFFSET_SEC);
      const many = Array.from({ length: MAX_ZONE_TRANSITIONS }, (_, i) => ({ atUtcMs: i * MIN_TRANSITION_SPACING_MS, offsetSec: i % 2 === 0 ? MAX_ZONE_OFFSET_SEC : -MAX_ZONE_OFFSET_SEC }));
      const dense = zone({ transitions: many });
      expect(dense.offsetSeconds((MAX_ZONE_TRANSITIONS - 1) * MIN_TRANSITION_SPACING_MS)).toBe(-MAX_ZONE_OFFSET_SEC);
      // Even swinging 36 hours every hour, resolving a local time stays a short scan.
      let widest = 0;
      for (let minutes = 0; minutes < 48 * 60; minutes += 10) {
        resetWork();
        const instant = dense.resolveLocal(1000 * MIN_TRANSITION_SPACING_MS + minutes * 60_000);
        expect(Number.isFinite(instant)).toBe(true);
        widest = Math.max(widest, WORK.zoneScan);
      }
      expect(widest).toBeLessThanOrEqual(38);
      expect(widest).toBeGreaterThan(1);
    });
    it("every lazy function evaluates each taken thunk exactly once", () => {
      const counted = (value: Value) => {
        const thunk = () => {
          thunk.calls++;
          return value;
        };
        thunk.calls = 0;
        return thunk;
      };
      const cases: [string, Value[], number[]][] = [
        ["IF", [true, 1, 2], [1, 1, 0]],
        ["IF", [false, 1, 2], [1, 0, 1]],
        ["IF", [true], [1]],
        ["CHOOSE", [2, "a", "b"], [1, 0, 1]],
        ["IFERROR", [errorValue("#REF!"), 1], [1, 1]],
        ["IFERROR", [1, 2], [1, 0]],
        ["IFNA", [errorValue("#N/A"), 1], [1, 1]],
        ["IFNA", [1, 2], [1, 0]],
      ];
      for (const [name, values, calls] of cases) {
        const thunks = values.map(counted);
        LAZY_FUNCTIONS.get(name)!(thunks);
        expect(thunks.map((t) => t.calls), `${name}${show(values)}`).toEqual(calls);
      }
    });

    it("searches a zone with many transitions, and a positive-offset fall-back", () => {
      const hour = 3_600_000;
      const many: ZoneData = { name: "many", tzdataVersion: "t", initialOffsetSec: 0, transitions: Array.from({ length: 41 }, (_, i) => ({ atUtcMs: (i + 1) * 100 * hour, offsetSec: (i % 2 === 0 ? 1 : 0) * 3600 })) };
      const zone = createZoneContext(many, 0);
      for (let i = 0; i < 41; i++) {
        const at = (i + 1) * 100 * hour;
        expect(zone.offsetSeconds(at - 1)).toBe(i === 0 || i % 2 === 0 ? 0 : 3600);
        expect(zone.offsetSeconds(at)).toBe(i % 2 === 0 ? 3600 : 0);
      }
      const at = 100 * hour;
      const fallback = createZoneContext({ name: "f", tzdataVersion: "t", initialOffsetSec: 3600, transitions: [{ atUtcMs: at, offsetSec: 0 }] }, 0);
      expect(fallback.resolveLocal(at + 3_599_000)).toBe(at - 1000);
      expect(fallback.resolveLocal(at + 3_600_000)).toBe(at + 3_600_000);
    });

    it("resolves random zones like a brute-force scan", () => {
      const next = rng(52);
      for (let z = 0; z < 300; z++) {
        let at = next(40_000_000);
        const initial = next(28_801) - 14_400;
        const transitions = Array.from({ length: next(6) + 1 }, () => {
          // Transitions at least an hour apart, as zones require, and often within the 8-hour offset spread.
          at += next(100_000_000) + 3_600_000;
          return { atUtcMs: at, offsetSec: next(28_801) - 14_400 };
        });
        const zone = createZoneContext({ name: "r", tzdataVersion: "t", initialOffsetSec: initial, transitions }, 0);
        const offsets = [initial, ...transitions.map((t) => t.offsetSec)];
        const brute = (local: number) => {
          let skippedTo = Infinity;
          for (let i = 0; i < offsets.length; i++) {
            const start = i === 0 ? -Infinity : transitions[i - 1]!.atUtcMs;
            const end = i === transitions.length ? Infinity : transitions[i]!.atUtcMs;
            const instant = local - offsets[i]! * 1000;
            if (instant >= start && instant < end) return instant;
            if (start + offsets[i]! * 1000 > local && start < skippedTo) skippedTo = start;
          }
          return skippedTo;
        };
        for (let i = 0; i < 200; i++) {
          const local = next(at + 100_000_000);
          expect(zone.resolveLocal(local), `zone ${z} local ${local}`).toBe(brute(local));
        }
      }
      expect(zones.NY!.resolveLocal(1730599185626)).toBe(1730613585626);
    });

    it("finds a local time that exists after a gap and a quick fall-back", () => {
      const hour = 3_600_000;
      // A two-hour jump forward, then back an hour later: the closest two transitions may be.
      const zone = createZoneContext({ name: "x", tzdataVersion: "t", initialOffsetSec: 0, transitions: [{ atUtcMs: 2 * hour, offsetSec: 7200 }, { atUtcMs: 3 * hour, offsetSec: 0 }] }, 0);
      expect(zone.resolveLocal(3.5 * hour)).toBe(3.5 * hour);
      expect(zone.resolveLocal(2.5 * hour)).toBe(2 * hour);
      expect(zone.resolveLocal(4.5 * hour)).toBe(2.5 * hour);
    });

    it("applies a transition from its instant inclusive", () => {
      const ny = zones.NY!;
      const at = vectors.zones.NY!.transitions[0]!.atUtcMs;
      expect(ny.offsetSeconds(at - 1)).toBe(-18_000);
      expect(ny.offsetSeconds(at)).toBe(-14_400);
    });

    it("a zone with no transitions has one offset everywhere", () => {
      expect(utc.offsetSeconds(-1e15)).toBe(0);
      expect(utc.resolveLocal(12_345)).toBe(12_345);
      expect(utc.promote(1)).toBe(86_400_000);
    });

    it("promotes a wholly skipped day to the next valid instant", () => {
      const apia = zones.APIA!;
      const skipped = daysFromCivil(2011, 12, 30);
      const transition = vectors.zones.APIA!.transitions[0]!.atUtcMs;
      expect(apia.promote(skipped)).toBe(transition);
      expect(apia.promote(skipped + 1)).toBe(transition);
      const date: Value = { t: "date", days: skipped };
      const instant: Value = { t: "datetime", ms: transition };
      expect(arithmetic("-", date, instant, apia)).toBe(0);
    });

    it("uses the earlier of two repeated instants, and the first midnight of a day", () => {
      const ny = zones.NY!;
      const local = Date.UTC(2024, 10, 3, 1, 30);
      expect(ny.resolveLocal(local)).toBe(Date.UTC(2024, 10, 3, 5, 30));
      expect(ny.promote(daysFromCivil(2024, 11, 3))).toBe(Date.UTC(2024, 10, 3, 4));
    });

    it("keeps a date tag through a date argument, and a count's Empty as 0", () => {
      expect(DATE_FUNCTIONS.get("YEAR")!([DATE_EMPTY], utc)).toBe(DATE_EMPTY);
      expect(DATE_FUNCTIONS.get("EDATE")!([{ t: "date", days: 0 }, DATE_EMPTY], utc)).toStrictEqual({ t: "date", days: 0 });
      expect(DATE_FUNCTIONS.get("DATE")!([EMPTY, 1, 1], utc)).toBe(DATE_EMPTY);
    });

    it("keeps the Error's reason through every family", () => {
      const reasoned = errorValue("#REF!", "deleted");
      expect(DATE_FUNCTIONS.get("YEAR")!([reasoned], utc)).toBe(reasoned);
      expect(LOGIC_FUNCTIONS.get("AND")!([true, reasoned])).toBe(reasoned);
      expect(LAZY_FUNCTIONS.get("IF")!([() => reasoned])).toBe(reasoned);
    });

    it("converts whole numbers at their boundaries", () => {
      expect(toWhole(2.9999999999999996)).toBe(3);
      expect(toWhole(-0.5)).toBe(0);
      expect(Object.is(toWhole(-0.5), 0)).toBe(true);
      expect(toWhole(9007199254740991)).toBe(9007199254740991);
      expect(toWhole(9007199254740992)).toStrictEqual(errorValue("#NUM!"));
    });

    it("uses one clock reading, whatever the zone", () => {
      const first = DATE_FUNCTIONS.get("NOW")!([], utc);
      expect(DATE_FUNCTIONS.get("NOW")!([], zones.APIA!)).toStrictEqual(first);
      expect(DATE_FUNCTIONS.get("NOW")!([], utc)).toStrictEqual(first);
    });

    it("leaves no state between calls", () => {
      const run = () => show(vectors.dates.map((c) => DATE_FUNCTIONS.get(c[1])!(c[2], zones[c[0]]!)));
      expect(run()).toBe(run());
    });
  });
});
