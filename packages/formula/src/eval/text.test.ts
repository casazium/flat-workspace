import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { FUNCTIONS } from "../registry.ts";
import { platformDifferences, rng, type PlatformDifferences } from "../testing.ts";
import { UNCHARGED } from "./convert.ts";
import { createFuelMeter, FUEL_V1, textFuel } from "./fuel.ts";
import { concatenate, MAX_TEXT_CODE_POINTS, TEXT_FUNCTIONS, type TextContext } from "./functions-text.ts";
import { codePointLength, codePoints, foldKey, fromCodePoints, isLetter, isLetterOrMark, LONGEST_DECOMPOSITION, nfc, UNICODE_VERSION } from "./unicode.ts";
import { CellFuelExhausted, errorValue, type Value } from "./value.ts";
import { resetWork, WORK } from "./work.ts";

type Vectors = { functions: [string, Value[], Value][]; concat: [Value, Value, Value][] };
const vectors = JSON.parse(readFileSync(new URL("../../fixtures/text-vectors.json", import.meta.url), "utf8")) as Vectors;
const conformance = JSON.parse(readFileSync(new URL("../../fixtures/unicode-nfc-conformance.json", import.meta.url), "utf8")) as { version: string; cases: [string, string][] };
const dates = { promote: (days: number) => days * 86_400_000, offsetSeconds: () => 0, chargeComplex: UNCHARGED };
const nfcU = (text: string) => nfc(text, UNCHARGED);
const foldKeyU = (text: string) => foldKey(text, UNCHARGED);
const unlimited = createFuelMeter(Infinity);
const context: TextContext = { ...dates, charge: unlimited.charge, chargeText: unlimited.chargeText, chargeSearch: unlimited.chargeSearch, chargeComplex: unlimited.chargeComplex };
const metered = (limit: number) => {
  const meter = createFuelMeter(limit);
  const inner: TextContext = { ...dates, charge: meter.charge, chargeText: meter.chargeText, chargeSearch: meter.chargeSearch, chargeComplex: meter.chargeComplex };
  return { meter, context: inner };
};
const call = (name: string, ...args: Value[]) => TEXT_FUNCTIONS.get(name)!(args, context);
const show = (value: unknown) => JSON.stringify(value);
const TOO_LONG = errorValue("#VALUE!");
const COMBINING_ACUTE = String.fromCodePoint(0x301);
const HANGUL_L = String.fromCodePoint(0x1100);
const HANGUL_V = String.fromCodePoint(0x1161);
const HANGUL_LV = String.fromCodePoint(0xac00);
const E_ACUTE = String.fromCodePoint(0xe9);
const ch = (...points: number[]) => String.fromCodePoint(...points);
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const file = (path: string) => readFileSync(new URL(path, import.meta.url));

const FILES = ["work", "calendar", "number", "math", "value", "convert", "operators", "functions-math", "unicode", "functions-text"];
const tableText = readFileSync(new URL("./unicode-v1.json", import.meta.url), "utf8");
const read = (file: string) => readFileSync(new URL(`./${file}.ts`, import.meta.url), "utf8");
type Api = { functions: typeof TEXT_FUNCTIONS; concatenate: typeof concatenate; nfc: typeof nfc };

function load(file: string, from: string, to: string): Api {
  const parts = FILES.map((name) => {
    const text = read(name);
    if (name === file) expect(text).toContain(from);
    return stripTypeScriptTypes(name === file ? text.replace(from, to) : text).replace(/^import [\s\S]*?;$/gm, "").replace(/^export /gm, "");
  });
  return new Function(`const UNICODE_TABLE = ${tableText};\n${parts.join("\n")}\nreturn { functions: TEXT_FUNCTIONS, concatenate, nfc };`)() as Api;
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
  for (const [name, args, want] of vectors.functions) check(() => api.functions.get(name)!(args, context), want);
  for (const [a, b, want] of vectors.concat) check(() => api.concatenate([a, b], context), want);
  for (const [source, want] of conformance.cases) check(() => api.nfc(source, () => {}), want);
  const cap = "a".repeat(MAX_TEXT_CODE_POINTS);
  check(() => api.concatenate([cap, "b"], context), TOO_LONG);
  check(() => codePointLength(api.concatenate([cap, COMBINING_ACUTE], context) as string), MAX_TEXT_CODE_POINTS);
  check(() => api.functions.get("REPT")!(["a", MAX_TEXT_CODE_POINTS + 1], context), TOO_LONG);
  check(() => codePointLength(api.functions.get("REPT")!([HANGUL_V + HANGUL_L, 16384], context) as string), 16385);
  check(() => api.functions.get("REPT")!([ch(0x16d67), 65535], context), TOO_LONG);
  check(() => api.concatenate([`${"a".repeat(MAX_TEXT_CODE_POINTS - 2)}${ch(0x1e79)}`, ch(0x32d)], context), TOO_LONG);
  return count;
}

const MUTANTS: [string, string, string, string][] = [
  ["the cap is off by one", "functions-text", "export const MAX_TEXT_CODE_POINTS = 32_767;", "export const MAX_TEXT_CODE_POINTS = 32_768;"],
  ["the input limit is the cap itself", "functions-text", "const MAX_INPUT_CODE_POINTS = MAX_TEXT_CODE_POINTS * LONGEST_DECOMPOSITION;", "const MAX_INPUT_CODE_POINTS = MAX_TEXT_CODE_POINTS;"],
  ["REPT skips the exact length", "functions-text", "return produced(text.repeat(count), sink.chargeComplex);", "return nfc(text.repeat(count), sink.chargeComplex);"],
  ["joins aren't normalized", "functions-text", "badText() : produced(parts.join(\"\"), charge)", "badText() : parts.join(\"\")"],
  ["an Error loses to a conversion", "functions-text", "const error = firstError(args);\n  if (error !== null) return error;\n  const parsed", "const parsed"],
  ["FIND allows a start past the end", "functions-text", "if (start < 1 || start > points.length + 1) return badText();\n  if (needleText.length === 0) return start;\n  const index", "if (start < 1) return badText();\n  if (needleText.length === 0) return start;\n  const index"],
  ["FIND is 0-based", "functions-text", "return index < 0 ? badText() : index + 1;\n}\n\nconst SEARCH_CHUNK", "return index < 0 ? badText() : index;\n}\n\nconst SEARCH_CHUNK"],
  ["SEARCH doesn't fold", "functions-text", "const key = foldKey(needleText, sink.chargeComplex);", "const key = needleText;"],
  ["SUBSTITUTE skips the which check", "functions-text", "if (which < 1) return badText();", ""],
  ["SUBSTITUTE overlaps", "functions-text", "index = indexOfPoints(points, target, index + target.length)", "index = indexOfPoints(points, target, index + 1)"],
  ["TRIM removes tabs", "functions-text", "text.charCodeAt(start) === 32", "text.charCodeAt(start) <= 32"],
  ["TRIM leaves inner runs", "functions-text", ".replace(/ +/g, \" \")", ""],
  ["PROPER treats marks as breaks", "functions-text", "afterLetter = isLetterOrMark(cp);", "afterLetter = isLetterOrMark(cp) && cp < 0x300;"],
  ["PROPER uses uppercase", "functions-text", "titleCodePoint(cp) : lowerCodePoint(cp)", "upperCodePoint(cp) : lowerCodePoint(cp)"],
  ["PROPER titlecases non-letters", "functions-text", "isLetter(cp) && !afterLetter", "!afterLetter"],
  ["VALUE accepts a trailing dot", "functions-text", "(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)", "(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)"],
  ["VALUE lets underflow through", "functions-text", "|| (x === 0 && /[1-9]/.test(mantissa))", ""],
  ["VALUE ignores percent", "functions-text", "isPercent ? x / 100 : x", "x"],
  ["T converts numbers", "functions-text", "return isTextValue(value) ? value : \"\";", "return String(value);"],
  ["LEFT accepts a negative count", "functions-text", "return size < 0 ? badText() : produced(fromCodePoints(codePoints(text as string).slice(0, size)), context.chargeComplex);", "return produced(fromCodePoints(codePoints(text as string).slice(0, size)), context.chargeComplex);"],
  ["an explicit empty count takes the default", "functions-text", "const size = count < 2 ? 1 : (n as number);\n      return size < 0", "const size = (n as number) || 1;\n      return size < 0"],
  ["composition ignores blocking", "unicode", "const blocked = out.length - 1 > starter && (lastClass === 0 || lastClass >= cc);", "const blocked = false;"],
  ["marks aren't reordered", "unicode", "if (!ordered) sortRun(points, i, end);", ""],
  ["Hangul LV+T is skipped", "unicode", "if (a >= S_BASE && a < S_BASE + S_COUNT && (a - S_BASE) % T_COUNT === 0 && isHangulT(b)) return a + (b - T_BASE);", ""],
  ["excluded composites compose", "unicode", "if (count === 2 && !EXCLUDED.has(cp)) {", "if (count === 2) {"],
  ["a lone surrogate stays", "unicode", "out.push(unit >= 0xd800 && unit <= 0xdfff ? 0xfffd : unit);", "out.push(unit);"],
];

describe("text functions and pinned Unicode", () => {
  describe("positive", () => {
    it.each(vectors.functions.map((c) => [c[0], show(c[1]), show(c[2]), c] as const))("%s%s is %s", (_name, _args, _want, c) => {
      expect(TEXT_FUNCTIONS.get(c[0])!(c[1], context)).toStrictEqual(c[2]);
    });
    it.each(vectors.concat.map((c) => [show(c[0]), show(c[1]), show(c[2]), c] as const))("%s & %s is %s", (_a, _b, _want, c) => {
      expect(concatenate([c[0], c[1]], context)).toStrictEqual(c[2]);
    });

    it("implements exactly the registry's text category", () => {
      const names = [...FUNCTIONS.values()].filter((f) => f.category === "text").map((f) => f.name).sort();
      expect([...TEXT_FUNCTIONS.keys()].sort()).toEqual(names);
    });

    it("pins Unicode 18.0.0", () => {
      expect(UNICODE_VERSION).toBe("18.0.0");
      expect(conformance.version).toBe("18.0.0");
    });

    it("passes the official normalization conformance cases", () => {
      expect(conformance.cases.length).toBeGreaterThan(4000);
      for (const [source, want] of conformance.cases) if (nfcU(source) !== want) throw new Error(`NFC differs for ${show(source)}`);
    });

    it("keeps the Unicode data byte-identical to what was generated from the pinned files", () => {
      expect(sha(file("./unicode-v1.json"))).toBe("7ce14c558ffc0ca07fc230a10c23ecad4c2c9b76cd39cb3f2762fc8587feea6d");
      expect(sha(file("./unicode-v1.LICENSE.txt"))).toBe("e7a93b009565cfce55919a381437ac4db883e9da2126fa28b91d12732bc53d96");
      expect(sha(file("../../fixtures/unicode-nfc-conformance.json"))).toBe("ddebe6c7b9192098e8362684da096d11fe01f878fd2feb942302f30ece97e853");
    });

    it("every Hangul syllable survives NFC and recomposes from its jamo", () => {
      for (let index = 0; index < 11172; index++) {
        const syllable = ch(0xac00 + index);
        const l = 0x1100 + Math.floor(index / 588);
        const v = 0x1161 + Math.floor((index % 588) / 28);
        const t = index % 28;
        const jamo = t === 0 ? ch(l, v) : ch(l, v, 0x11a7 + t);
        if (nfcU(syllable) !== syllable || nfcU(jamo) !== syllable) throw new Error(`Hangul differs at ${index}`);
      }
    });

    it("joins equal the NFC of the whole text, whatever composes", () => {
      const pieces = ["a", "e", "d", COMBINING_ACUTE, HANGUL_L, HANGUL_V, HANGUL_LV, ch(0x11a8), ch(0x323), ch(0x9c7), ch(0x9be), E_ACUTE, ch(0x1e79), ch(0x32d), ch(0x16d67), ch(0x16d68), ""];
      const next = rng(41);
      for (let i = 0; i < 5000; i++) {
        const parts = Array.from({ length: next(5) + 1 }, () => nfcU(Array.from({ length: next(3) }, () => pieces[next(pieces.length)]!).join("")));
        expect(concatenate(parts, context), show(parts)).toBe(nfcU(parts.join("")));
      }
    });

    it("the case and letter tables agree with the engine's Unicode, apart from the reviewed differences", () => {
      const allowed = JSON.parse(file("../../fixtures/unicode-platform-differences.json").toString()) as Record<string, PlatformDifferences>;
      const version = process.versions.unicode!;
      expect(Object.keys(allowed), `no reviewed list for Unicode ${version}`).toContain(version);
      expect(platformDifferences()).toEqual(allowed[version]);
    }, 60_000);

    it("charges REPT and SUBSTITUTE for their output before building it", () => {
      const cost = (name: string, limit: number, ...args: Value[]) => {
        const { meter, context: cell } = metered(limit);
        try {
          return [TEXT_FUNCTIONS.get(name)!(args, cell), meter.total];
        } catch (error) {
          return [(error as Error).name, meter.total];
        }
      };
      const text = FUEL_V1.costs.textPer16CodePoints;
      expect(cost("REPT", Infinity, "ab", 3)).toEqual(["ababab", text]);
      expect(cost("REPT", Infinity, "a", 4000)).toEqual(["a".repeat(4000), 250 * text]);
      expect(cost("REPT", Infinity, "a", 0)).toEqual(["", 0]);
      expect(cost("SUBSTITUTE", Infinity, "aaaa", "a", "bbbbbbbb")).toEqual(["b".repeat(32), 2 * text]);
      expect(cost("SUBSTITUTE", Infinity, "abc", "x", "y")).toEqual(["abc", 0]);
      expect(cost("REPT", 100, "a", 4000)[1]).toBe(250 * text);
    });

    it("pins SEARCH's fuel", () => {
      const cost = (...args: Value[]) => {
        const { meter, context: cell } = metered(Infinity);
        const result = TEXT_FUNCTIONS.get("SEARCH")!(args, cell);
        return [result, meter.total];
      };
      // Text fuel for the arguments (at least one block), one step per code point of the folded decompositions the
      // window's leading edge enters (in chunks of 1,024 characters), and one unit per candidate code point.
      const { textPer16CodePoints: text, searchStep: step, searchCodePoint: candidate } = FUEL_V1.costs;
      expect(cost("", "")).toEqual([1, text]);
      // U+AC00 decomposes to two jamo, and é to e and a mark: two steps each.
      expect(cost(ch(0xac00), ch(0xac00))).toEqual([1, text + 2 * step + 2 * candidate]);
      expect(cost(E_ACUTE, E_ACUTE)).toEqual([1, text + 2 * step + 2 * candidate]);
      // U+1F82 folds and decomposes to four, and the chunk is paid whole: ten characters, forty steps.
      expect(cost("z", ch(0x1f82).repeat(10))).toEqual([TOO_LONG, text + 40 * step]);
      expect(cost("1%", " 12 ")).toEqual([TOO_LONG, text + 4 * step]);
      expect(cost("a", "abc", 5)).toEqual([TOO_LONG, text]);
      expect(cost("1%".repeat(500), "2 ".repeat(1500))).toEqual([TOO_LONG, 250 * text + 3000 * step]);
    });

    it("FIND and SUBSTITUTE match a naive reference on repetitive text", () => {
      const next = rng(43);
      const word = (n: number) => Array.from({ length: next(n) + 1 }, () => "ab"[next(2)]!).join("");
      for (let i = 0; i < 6000; i++) {
        const text = word(16);
        const needle = word(5);
        const start = next(text.length + 1) + 1;
        const at = text.indexOf(needle, start - 1);
        expect(call("FIND", needle, text, start), `${needle} in ${text} from ${start}`).toStrictEqual(at < 0 ? TOO_LONG : at + 1);
        expect(call("SUBSTITUTE", text, needle, "X"), `${needle} in ${text}`).toBe(text.split(needle).join("X"));
      }
    });

    it("SEARCH agrees with its definition on combining text", () => {
      const pieces = ["a", "A", "e", "E", "s", "S", "k", "d", E_ACUTE, COMBINING_ACUTE, ch(0x323), ch(0x17f), ch(0x345), ch(0x31b), ch(0x212a), ch(0x308), HANGUL_L, HANGUL_V, ch(0x16d67)];
      const next = rng(42);
      for (let i = 0; i < 1500; i++) {
        const make = (n: number) => nfcU(Array.from({ length: next(n) + 1 }, () => pieces[next(pieces.length)]!).join(""));
        const text = codePoints(make(6));
        const needle = make(2);
        const key = foldKeyU(needle);
        let want: Value = TOO_LONG;
        outer: for (let start = 0; start < text.length; start++) {
          for (let end = start + 1; end <= text.length; end++) {
            if (foldKeyU(fromCodePoints(text.slice(start, end))) === key) {
              want = start + 1;
              break outer;
            }
          }
        }
        expect(call("SEARCH", needle, fromCodePoints(text)), `${show(needle)} in ${show(fromCodePoints(text))}`).toStrictEqual(want);
      }
    });
  });

  describe("negative", () => {
    it.each(MUTANTS)("the vectors catch this mutant: %s", (_name, file, from, to) => {
      expect(failures(load(file, from, to))).toBeGreaterThan(0);
    });

    it("the unmodified source passes the same check", () => {
      expect(failures(load("functions-text", "const badText", "const badText"))).toBe(0);
    });

    it("never uses a platform Unicode, locale or banned math function", () => {
      for (const file of ["unicode", "functions-text"]) {
        const code = read(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
        expect(code, file).not.toMatch(/\.normalize\(|toLowerCase|toUpperCase|toLocale|localeCompare|\bIntl\b|Math\.(pow|exp|log|expm1|cbrt|hypot)|\*\*/);
      }
    });

    it("rejects text over the cap, in every producing function", () => {
      const cap = "a".repeat(MAX_TEXT_CODE_POINTS);
      expect(concatenate([cap, "b"], context)).toStrictEqual(TOO_LONG);
      expect(call("CONCATENATE", cap, "b")).toStrictEqual(TOO_LONG);
      expect(call("REPT", "ab", MAX_TEXT_CODE_POINTS)).toStrictEqual(TOO_LONG);
      expect(call("REPLACE", cap, 1, 0, "b")).toStrictEqual(TOO_LONG);
      expect(call("SUBSTITUTE", cap, "a", "bb")).toStrictEqual(TOO_LONG);
      expect(call("UPPER", `${cap}b`)).toStrictEqual(TOO_LONG);
      expect(concatenate([{ t: "list", items: [cap, "b"] }], context)).toStrictEqual(TOO_LONG);
    });

    it("rejects text NFC makes longer than its parts", () => {
      const nearCap = `${"a".repeat(MAX_TEXT_CODE_POINTS - 2)}${ch(0x1e79)}`;
      expect(concatenate([nearCap, ch(0x32d)], context)).toStrictEqual(TOO_LONG);
      expect(call("CONCATENATE", nearCap, ch(0x32d))).toStrictEqual(TOO_LONG);
      expect(call("REPLACE", nearCap, MAX_TEXT_CODE_POINTS, 0, ch(0x32d))).toStrictEqual(TOO_LONG);
      expect(call("REPT", ch(0x32d, 0x1e79), 16383)).toStrictEqual(TOO_LONG);
      expect(call("SUBSTITUTE", "x".repeat(16383), "x", ch(0x32d, 0x1e79))).toStrictEqual(TOO_LONG);
    });

    it("rejects long text on SUBSTITUTE's unchanged paths", () => {
      const long = "a".repeat(40_000);
      expect(call("SUBSTITUTE", long, "zz", "y")).toStrictEqual(TOO_LONG);
      expect(call("SUBSTITUTE", long, "", "y")).toStrictEqual(TOO_LONG);
      expect(call("SUBSTITUTE", long, "a", "b", 50_000)).toStrictEqual(TOO_LONG);
    });

    it("applies the cap to a List argument", () => {
      expect(call("LEN", { t: "list", items: ["a".repeat(30_000), "a".repeat(30_000)] })).toStrictEqual(TOO_LONG);
      expect(call("LEN", { t: "list", items: ["a".repeat(32_764), "b"] })).toBe(MAX_TEXT_CODE_POINTS);
    });

    it("SEARCH charges its cell's meter, so several searches share one limit", () => {
      const text = "ab".repeat(800);
      const needle = `${"a".repeat(500)}${"b".repeat(500)}`;
      const search = TEXT_FUNCTIONS.get("SEARCH")!;
      const probe = metered(Infinity);
      expect(search([needle, text], probe.context)).toStrictEqual(TOO_LONG);
      const spent = probe.meter.total;
      expect(spent).toBeGreaterThan(100_000);
      // A limit room for one search and a half: the second runs out partway.
      const { meter, context: cell } = metered(Math.floor(spent * 1.5));
      expect(search([needle, text], cell)).toStrictEqual(TOO_LONG);
      expect(meter.total).toBe(spent);
      expect(() => search([needle, text], cell)).toThrow(CellFuelExhausted);
    });

    it("SEARCH's charge doesn't depend on an unrelated character", () => {
      const search = TEXT_FUNCTIONS.get("SEARCH")!;
      const needle = `${"ab".repeat(499)}ba`;
      const cost = (tail: string) => {
        const { meter, context: cell } = metered(Infinity);
        const result = search([needle, `${"ab".repeat(1500)}ba${tail}`], cell);
        return { result, steps: meter.units.searchStep, candidates: meter.units.searchCodePoint, complex: meter.units.complexTextPer16 };
      };
      const plain = cost(" x");
      // The leading edge ends at 3,002 of 3,004 code points, in the chunk that reaches the end; 1,001 candidates of 2,000 code points each.
      expect(plain).toEqual({ result: 2003, steps: 3004, candidates: 2_002_000, complex: 0 });
      expect(cost(" y")).toEqual(plain);
      // Decomposed jamo make the text complex: its one normalization pays for 3,004 units, and composes them into one
      // syllable of two folded code points, so the search itself costs the same.
      expect(cost("\u1100\u1161")).toEqual({ ...plain, complex: 188 });
    });

    it("SEARCH's multiset filter avoids charging for impossible slices", () => {
      const { meter, context: cell } = metered(Infinity);
      expect(TEXT_FUNCTIONS.get("SEARCH")!(["c".repeat(1000), `${"ab".repeat(1000)}${COMBINING_ACUTE}`], cell)).toStrictEqual(TOO_LONG);
      expect(meter.units.searchCodePoint).toBe(0);
      expect(meter.units.searchStep).toBe(2001);
    });

    it("converts SUBSTITUTE's which and REPT's count before a failing text conversion", () => {
      const late: TextContext = { ...context, offsetSeconds: () => 7200 };
      const instant: Value = { t: "datetime", ms: 253402300799999 };
      expect(TEXT_FUNCTIONS.get("SUBSTITUTE")!([instant, "a", "b", 0], late)).toStrictEqual(TOO_LONG);
      expect(TEXT_FUNCTIONS.get("REPT")!([instant, -1], late)).toStrictEqual(TOO_LONG);
    });

    it("an oversized List is rejected without building it", () => {
      const huge = "x".repeat(300_000);
      const list: Value = { t: "list", items: Array<string>(2000).fill(huge) };
      expect(call("LEN", list)).toStrictEqual(TOO_LONG);
      expect(concatenate([list, "a"], context)).toStrictEqual(TOO_LONG);
      expect(concatenate([list, { t: "list", items: ["a", errorValue("#N/A")] }], context)).toStrictEqual(errorValue("#N/A"));
    });

    it("rejects long values from every slicing and mapping function", () => {
      const long = "a".repeat(40_000);
      for (const [name, args] of [["LEFT", [long, 40_000]], ["RIGHT", [long, 40_000]], ["MID", [long, 1, 40_000]], ["TRIM", [long]], ["PROPER", [long]], ["LOWER", [long]]] as const) {
        expect(TEXT_FUNCTIONS.get(name)!(args, context), name).toStrictEqual(TOO_LONG);
      }
      expect(call("REPT", "a".repeat(MAX_TEXT_CODE_POINTS), 100_000)).toStrictEqual(TOO_LONG);
    });

    it("refuses a huge REPT without allocating it", () => {
      expect(call("REPT", "abc", Number.MAX_SAFE_INTEGER)).toStrictEqual(TOO_LONG);
      expect(call("REPT", "a", 1e300)).toStrictEqual(errorValue("#NUM!"));
      expect(call("REPT", ch(0x16d67), 2e8)).toStrictEqual(TOO_LONG);
      expect(call("REPT", ch(0x16d67), 9e15)).toStrictEqual(TOO_LONG);
    });
  });

  describe("edge cases", () => {
    it("charges REPT's and SUBSTITUTE's output in UTF-16 units, so an emoji pays twice a letter", () => {
      const textUnits = (name: string, ...args: Value[]) => {
        const { meter, context: cell } = metered(Infinity);
        TEXT_FUNCTIONS.get(name)!(args, cell);
        return meter.units.textPer16CodePoints;
      };
      const emoji = String.fromCodePoint(0x1f600);
      // The difference between 3,200 and 1,600 copies is only the output's charge.
      const repeatDelta = (text: string) => textUnits("REPT", text, 3200) - textUnits("REPT", text, 1600);
      expect(repeatDelta("a")).toBe(100);
      expect(repeatDelta(emoji)).toBe(200);
      const substituteDelta = (replacement: string) => textUnits("SUBSTITUTE", "a".repeat(3200), "a", replacement) - textUnits("SUBSTITUTE", "a".repeat(1600), "a", replacement);
      expect(substituteDelta(emoji) - substituteDelta("b")).toBe(100);
      // The cap stays in code points: 16,383 emoji is 32,766 units, within it.
      expect(typeof call("REPT", emoji, 16_383)).toBe("string");
      expect(call("REPT", emoji, 32_768)).toStrictEqual(TOO_LONG);
    });

    it("charges SEARCH's walk a chunk at a time, ahead of the leading edge, from the start position", () => {
      const steps = (args: Value[], limit = Infinity) => {
        const { meter, context: cell } = metered(limit);
        resetWork();
        let result: Value | string;
        try {
          result = TEXT_FUNCTIONS.get("SEARCH")!(args, cell);
        } catch (error) {
          if (!(error instanceof CellFuelExhausted)) throw error;
          result = "aborted";
        }
        return { result, paid: meter.units.searchStep, walked: WORK.searchSteps };
      };
      const text = "a".repeat(5000);
      // An early match pays the whole first chunk; one past a chunk's end pays the next.
      expect(steps(["a", text])).toEqual({ result: 1, paid: 1024, walked: 1 });
      expect(steps(["b", text])).toEqual({ result: TOO_LONG, paid: 5000, walked: 5000 });
      expect(steps(["a", text, 1025])).toEqual({ result: 1025, paid: 1024, walked: 1 });
      expect(steps(["a", text, 4999])).toEqual({ result: 4999, paid: 2, walked: 1 });
      expect(steps(["b", "a".repeat(1024)])).toEqual({ result: TOO_LONG, paid: 1024, walked: 1024 });
      expect(steps(["b", "a".repeat(1025)])).toEqual({ result: TOO_LONG, paid: 1025, walked: 1025 });
      // The leading edge runs a needle's length ahead of the start; it is paid before it moves.
      expect(steps(["b".repeat(2000), text])).toMatchObject({ result: TOO_LONG, paid: 5000 });
      // A budget that runs out mid-walk stops it before the unpaid chunk.
      const budget = textFuel(5001) + 2048 * FUEL_V1.costs.searchStep;
      const cut = steps(["b", text], budget);
      expect(cut).toEqual({ result: "aborted", paid: 2048, walked: 2048 });
    });

    it("accepts exactly the cap", () => {
      expect(MAX_TEXT_CODE_POINTS).toBe(32_767);
      expect(LONGEST_DECOMPOSITION).toBe(4);
      const cap = "a".repeat(MAX_TEXT_CODE_POINTS);
      for (const [name, args] of [["UPPER", [cap]], ["LOWER", [cap]], ["PROPER", [cap]], ["TRIM", [cap]], ["LEFT", [cap, 40_000]], ["RIGHT", [cap, 40_000]], ["MID", [cap, 1, 40_000]], ["REPLACE", [cap, 1, 1, "a"]], ["SUBSTITUTE", [cap, "a", "b"]]] as const) {
        expect(TEXT_FUNCTIONS.get(name)!(args, context), name).toHaveLength(MAX_TEXT_CODE_POINTS);
      }
      expect(call("REPT", HANGUL_V + HANGUL_L, 32_766)).toSatisfy((r) => codePointLength(r as string) === MAX_TEXT_CODE_POINTS);
      expect(call("REPT", HANGUL_V + HANGUL_L, 32_767)).toStrictEqual(TOO_LONG);
      expect(call("REPT", ch(0x16d67), 65_534)).toSatisfy((r) => codePointLength(r as string) === MAX_TEXT_CODE_POINTS);
      expect(concatenate([`${"a".repeat(32_765)}d${COMBINING_ACUTE}`, ch(0x323)], context)).toSatisfy((r) => codePointLength(r as string) === MAX_TEXT_CODE_POINTS);
      expect(concatenate([cap.slice(1), "b"], context)).toHaveLength(MAX_TEXT_CODE_POINTS);
      expect(call("REPT", "a", MAX_TEXT_CODE_POINTS)).toHaveLength(MAX_TEXT_CODE_POINTS);
      expect(call("T", `${cap}b`)).toHaveLength(MAX_TEXT_CODE_POINTS + 1);
      expect(call("LEN", `${cap}b`)).toBe(MAX_TEXT_CODE_POINTS + 1);
    });

    it("counts the cap after normalizing the join", () => {
      const cap = "a".repeat(MAX_TEXT_CODE_POINTS);
      const joined = concatenate([cap, COMBINING_ACUTE], context) as string;
      expect(codePointLength(joined)).toBe(MAX_TEXT_CODE_POINTS);
      expect(joined.endsWith(String.fromCodePoint(0xe1))).toBe(true);
    });

    it("REPT measures compositions across its joins", () => {
      const result = call("REPT", HANGUL_V + HANGUL_L, 16384) as string;
      expect(codePointLength(result)).toBe(16385);
      expect(call("REPT", HANGUL_V + HANGUL_L, 32768)).toStrictEqual(TOO_LONG);
    });

    it("replaces a lone surrogate at every boundary", () => {
      const lone = String.fromCharCode(0xd800);
      const replacement = String.fromCodePoint(0xfffd);
      expect(nfcU(`${String.fromCodePoint(0x301)}${lone}`).endsWith(replacement)).toBe(true);
      expect(codePoints(lone)).toEqual([0xfffd]);
      expect(codePoints(`a${lone}b`)).toEqual([0x61, 0xfffd, 0x62]);
      expect(codePoints(String.fromCharCode(0xdc00))).toEqual([0xfffd]);
      expect(codePoints(String.fromCharCode(0xdc00, 0xdc00))).toEqual([0xfffd, 0xfffd]);
      expect(codePoints(ch(0x10fc00))).toEqual([0x10fc00]);
      expect(codePoints(ch(0x10ffff))).toEqual([0x10ffff]);
      expect(codePoints(ch(0xd7ff, 0xe000))).toEqual([0xd7ff, 0xe000]);
      expect(codePoints(`${lone}${ch(0xe000)}`)).toEqual([0xfffd, 0xe000]);
      expect(codePoints(String.fromCharCode(0xdbff, 0xdfff))).toEqual([0x10ffff]);
      expect(foldKeyU(ch(0x30b, 0x345))).toBe(foldKeyU(nfcU(ch(0x30b, 0x345))));
      expect(codePointLength(`a${lone}b`)).toBe(3);
    });

    it("handles text longer than a single argument spread", () => {
      const points = Array<number>(20_000).fill(0x1f600);
      expect(codePointLength(fromCodePoints(points))).toBe(20_000);
    });

    it("FIND stays linear on repetitive text", () => {
      const text = `${"a".repeat(30_000)}b`;
      const needle = `${"a".repeat(15_000)}b`;
      expect(call("FIND", needle, text)).toBe(15_001);
      expect(call("SEARCH", needle, text)).toBe(15_001);
    });

    it("keeps Unicode's letter and mark categories", () => {
      expect(isLetterOrMark(0x41)).toBe(true);
      expect(isLetterOrMark(0x301)).toBe(true);
      expect(isLetterOrMark(0x4e00)).toBe(true);
      expect(isLetterOrMark(0xac00)).toBe(true);
      expect(isLetterOrMark(0x31)).toBe(false);
      expect(isLetterOrMark(0x20)).toBe(false);
      expect(isLetter(0x41)).toBe(true);
      expect(isLetter(0x301)).toBe(false);
      expect(isLetter(0x24d0)).toBe(false);
    });

    it("long mark runs normalize in near-linear time", () => {
      const marks = `a${ch(0x301).repeat(100_000)}${ch(0x323).repeat(100_000)}`;
      const started = performance.now();
      expect(codePointLength(nfcU(marks))).toBe(200_000);
      expect(performance.now() - started).toBeLessThan(5_000);
    });

    it("leaves Hangul outside the composing ranges alone", () => {
      for (const points of [[0x1113, 0x1161], [0x1100, 0x1176], [0xac00, 0x11c3], [0xabe4, 0x11a8], [0xd7a4, 0x11a8], [0xd7a4, 0x301], [0xac00, 0x4e2d]]) {
        const text = ch(...points);
        expect(nfcU(text), points.join(" ")).toBe(text);
      }
    });

    it("sorts a long mark run stably and completely", () => {
      const result = nfcU(`a${ch(0x301, 0x300).repeat(500)}${ch(0x323).repeat(500)}`);
      expect(result).toBe(`${ch(0x1ea1)}${ch(0x323).repeat(499)}${ch(0x301, 0x300).repeat(500)}`);
    });

    it("shrinking text is accepted even when its input was long", () => {
      expect(call("SUBSTITUTE", "a".repeat(70_000), "a", "")).toBe("");
    });

    it("folded keys treat sharp s and dotted I as distinct", () => {
      expect(foldKeyU("STRASSE")).not.toBe(foldKeyU(`STRA${String.fromCodePoint(0xdf)}E`));
      expect(foldKeyU(String.fromCodePoint(0x130))).not.toBe(foldKeyU("i"));
      expect(foldKeyU(String.fromCodePoint(0x3c2))).toBe(foldKeyU(String.fromCodePoint(0x3a3)));
    });

    it("leaves no state between calls", () => {
      expect(unlimited.total).toBeGreaterThan(0);
      const first = show(vectors.functions.map((c) => TEXT_FUNCTIONS.get(c[0])!(c[1], context)));
      call("REPT", "a", Number.MAX_SAFE_INTEGER);
      expect(show(vectors.functions.map((c) => TEXT_FUNCTIONS.get(c[0])!(c[1], context)))).toBe(first);
    });
  });
});
