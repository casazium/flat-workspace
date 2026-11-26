import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import type { FormulaDefinition, Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { rng } from "../testing.ts";
import { UNCHARGED } from "./convert.ts";
import { cellKey, evaluateInternal, type CellKey, type RowSource, type SchemaSnapshot, type StoredValue } from "./evaluate.ts";
import { FUEL_V1, textBlocks, type FuelKind } from "./fuel.ts";
import { findFolded } from "./functions-text.ts";
import TABLE from "./unicode-v1.json" with { type: "json" };
import {
  codePoints,
  combiningClass,
  complexBlocks,
  decomposedLength,
  foldCodePoint,
  foldedDecomposition,
  foldKey,
  forEachFoldedPart,
  fromCodePoints,
  isLetter,
  isLetterOrMark,
  lowerCodePoint,
  mapCodePoints,
  nfc,
  nfcFull,
  passesQuickCheck,
  titleCodePoint,
  upperCodePoint,
} from "./unicode.ts";
import { resetWork, WORK } from "./work.ts";

/**
 * The NFC quick check and where complex text pays (evaluator plan, PR 9 revision). Text that passes the check must be
 * NFC already; text that fails pays `complexTextPer16` at each normalization point, before the slow path runs.
 */

const ch = (...points: number[]) => String.fromCodePoint(...points);
// The full algorithm, so a quick check that wrongly passes text can't also vouch for it.
const unchanged = (text: string) => nfcFull(text) === text;

// The decomposition table, read independently of unicode.ts.
const decompositions = new Map<number, number[]>();
for (let i = 0, cp = 0; i < TABLE.decomposition.length; ) {
  cp += TABLE.decomposition[i]!;
  const count = TABLE.decomposition[i + 1]!;
  decompositions.set(cp, TABLE.decomposition.slice(i + 2, i + 2 + count));
  i += 2 + count;
}
const firsts = new Set<number>([...decompositions.values()].filter((parts) => parts.length === 2).map((parts) => parts[0]!));
for (let l = 0x1100; l < 0x1113; l++) firsts.add(l);
for (let s = 0xac00; s < 0xd7a4; s += 28) firsts.add(s);
const seconds = new Set<number>([...decompositions.values()].filter((parts) => parts.length === 2).map((parts) => parts[1]!));
const scalar = (cp: number) => cp < 0xd800 || cp > 0xdfff;
const isSyllable = (cp: number) => cp >= 0xac00 && cp < 0xd7a4;

const excluded = new Set<number>();
for (let i = 0, cp = 0; i < TABLE.excluded.length; i += 2) {
  cp += TABLE.excluded[i]!;
  for (let k = 0; k < TABLE.excluded[i + 1]!; k++) excluded.add(cp + k);
  cp += TABLE.excluded[i + 1]!;
}
/** Second elements of the compositions NFC makes: primary composites, from a starter. */
const composingSeconds = [...decompositions].filter(([cp, parts]) => parts.length === 2 && !excluded.has(cp) && combiningClass(parts[0]!) === 0).map(([, parts]) => parts[1]!);
// Every Maybe with no decomposition of its own: the code points the quick check decides from the one before them.
const RESOLVABLE = [...new Set([...composingSeconds, ...Array.from({ length: 21 }, (_, i) => 0x1161 + i), ...Array.from({ length: 27 }, (_, i) => 0x11a8 + i)])]
  .filter((cp) => !decompositions.has(cp))
  .sort((x, y) => x - y);
/** Whether the rule decides `previous` then `maybe` exactly: a class-0 Maybe after anything, or any after a plain starter. */
const decidable = (previous: number, maybe: number) => combiningClass(maybe) === 0 || (combiningClass(previous) === 0 && !decompositions.has(previous) && !isSyllable(previous));

// ---- The quick check rebuilt from unicode.ts with one change, to show the tests catch it. ----

const unicodeSource = readFileSync(new URL("./unicode.ts", import.meta.url), "utf8");
const tableSource = readFileSync(new URL("./unicode-v1.json", import.meta.url), "utf8");
type QuickCheck = { passesQuickCheck: typeof passesQuickCheck; nfc: typeof nfc; work: { textCodePoints: number; complexUnits: number } };
function mutant(from: string, to: string): QuickCheck {
  expect(unicodeSource).toContain(from);
  const body = stripTypeScriptTypes(unicodeSource.replace(from, to)).replace(/^import [\s\S]*?;$/gm, "").replace(/^export /gm, "");
  return new Function(`const UNICODE_TABLE = ${tableSource};\nconst WORK = { textCodePoints: 0, complexUnits: 0 };\n${body}\nreturn { passesQuickCheck, nfc, work: WORK };`)() as QuickCheck;
}
/** Targeted texts: every first element, L, LV and plain starter before every resolvable Maybe, and chains of them. */
const TARGETED: string[] = (() => {
  const befores = [...firsts, 0x78, 0x921, 0xb95, 0x1e0b, 0x1f80, 0xac01];
  const out = befores.flatMap((before) => RESOLVABLE.map((maybe) => ch(before, maybe)));
  for (const [x, y] of [[0x11131, 0x11127], [0x1611e, 0x1611e], [0x1611e, 0x1611f], [0x16d63, 0x16d67]]) out.push(ch(x!, y!), ch(0x61, x!, y!));
  return out;
})();
/** How many targeted texts a quick check passes although NFC changes them. */
const wrongPasses = (check: QuickCheck) => TARGETED.filter((text) => check.passesQuickCheck(text) && !unchanged(text)).length;

// ---- Cells: one database, a text property `t` and formulas over it. ----

const id = (name: string) => `p_${name.padEnd(22, "x")}`;
const base = { version: 0, deletedAt: null };
const prop = (name: string, type: string): Property => ({ ...base, id: id(name), name, type, ...(type === "number" ? { format: "plain" } : {}) }) as Property;
const schema = (...formulas: string[]): SchemaSnapshot => ({ databases: [{ id: "db", titlePropertyId: id("t"), properties: [prop("t", "text"), prop("p", "person"), ...formulas.map((name) => prop(name, "formula"))] }] });

function cells(sources: Record<string, string>, values: Record<string, StoredValue>, cellFuel: number = FUEL_V1.cellFuel) {
  const definitions = new Map<string, FormulaDefinition>(
    Object.entries(sources).map(([name, source]) => [id(name), { propertyId: id(name), databaseId: "db", languageVersion: 1, source, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-25T00:00:00.000Z" }]),
  );
  const rows: RowSource = { rowIds: (db) => (db === "db" ? ["r"] : []), getValue: (_row, property) => values[property] ?? null, getEdges: () => [] };
  const units = new Map<CellKey, Readonly<Record<FuelKind, number>>>();
  const result = evaluateInternal(
    { schema: schema(...Object.keys(sources)), definitions, rows, readSet: { hash: "h" }, principal: "member", clock: { nowUtcMs: 0 }, zone: { name: "UTC", tzdataVersion: "test", initialOffsetSec: 0, transitions: [] }, maxLanguageVersion: 1 },
    { cellFuel, units },
  );
  return (name: string) => ({ cell: result.cells.get(cellKey("r", id(name)))!, units: units.get(cellKey("r", id(name)))! });
}
const one = (source: string, t: string, cellFuel?: number) => cells({ f: source }, { [id("t")]: t }, cellFuel)("f");
const complex = (source: string, t: string) => one(source, t).units.complexTextPer16;

const MARKS = ch(0x65, 0x301).repeat(20); // 40 units, 3 blocks; reading it composes it, so later steps pass
const STAYS = ch(0x78, 0x316, 0x301).repeat(20); // NFC already, but U+0301 after a mark can't be decided, so it fails the check everywhere
const SYLLABLES = ch(0xd55c, 0xae00).repeat(20); // passes

// The pinned tables' mappings and sets, read independently of unicode.ts's lookup tables.
const mapping = (flat: readonly number[]) => {
  const map = new Map<number, number>();
  for (let i = 0, cp = 0; i < flat.length; i += 2) {
    cp += flat[i]!;
    map.set(cp, cp + flat[i + 1]!);
  }
  return map;
};
const ranges = (flat: readonly number[]) => {
  const set = new Set<number>();
  for (let i = 0, cp = 0; i < flat.length; i += 2) {
    cp += flat[i]!;
    for (let k = 0; k < flat[i + 1]!; k++) set.add(cp + k);
    cp += flat[i + 1]!;
  }
  return set;
};

describe("the NFC quick check and complex-text charges", () => {
  describe("positive", () => {
    it("answers every per-character lookup from its fast table exactly as the pinned table does", () => {
      const maps = { fold: mapping(TABLE.fold), upper: mapping(TABLE.upper), lower: mapping(TABLE.lower), title: mapping(TABLE.title) };
      const letters = ranges(TABLE.letters);
      const lettersOrMarks = ranges(TABLE.letterOrMark);
      const classes = new Map<number, number>();
      for (let i = 0, cp = 0; i < TABLE.ccc.length; i += 2) classes.set((cp += TABLE.ccc[i]!), TABLE.ccc[i + 1]!);
      const wrong: string[] = [];
      for (let cp = 0; cp < 0x110000; cp++) {
        if (foldCodePoint(cp) !== (maps.fold.get(cp) ?? cp)) wrong.push(`fold ${cp}`);
        if (upperCodePoint(cp) !== (maps.upper.get(cp) ?? cp)) wrong.push(`upper ${cp}`);
        if (lowerCodePoint(cp) !== (maps.lower.get(cp) ?? cp)) wrong.push(`lower ${cp}`);
        if (titleCodePoint(cp) !== (maps.title.get(cp) ?? cp)) wrong.push(`title ${cp}`);
        if (isLetter(cp) !== letters.has(cp)) wrong.push(`letter ${cp}`);
        if (isLetterOrMark(cp) !== lettersOrMarks.has(cp)) wrong.push(`letter or mark ${cp}`);
        if (combiningClass(cp) !== (classes.get(cp) ?? 0)) wrong.push(`class ${cp}`);
      }
      expect(wrong).toEqual([]);
      // The mappings reach above the BMP, so both halves of each lookup are exercised.
      expect([...maps.fold.keys()].some((cp) => cp >= 0x10000)).toBe(true);
    });

    it("visits every code point's precomputed folded decomposition exactly as it is built", () => {
      const wrong: number[] = [];
      for (let cp = 0; cp < 0x110000; cp++) {
        const parts: number[] = [];
        forEachFoldedPart(cp, (part) => parts.push(part));
        const built = foldedDecomposition(cp);
        if (parts.length !== built.length || parts.some((part, i) => part !== built[i])) wrong.push(cp);
      }
      expect(wrong).toEqual([]);
      const deep: number[] = [];
      forEachFoldedPart(0x1f82, (part) => deep.push(part));
      // Folded first, then decomposed: the iota subscript stays U+0345.
      expect(deep).toEqual([0x3b1, 0x313, 0x300, 0x345]);
    });

    it("never passes a code point that NFC changes", () => {
      const wrong: number[] = [];
      for (let cp = 0; cp < 0x110000; cp++) if (scalar(cp) && passesQuickCheck(ch(cp)) && !unchanged(ch(cp))) wrong.push(cp);
      expect(wrong).toEqual([]);
    });

    it("fails every pair a primary composite recomposes from, so it can't skip a composition", () => {
      const wrong: string[] = [];
      for (const [cp, parts] of decompositions) if (parts.length === 2 && passesQuickCheck(ch(...parts)) && !unchanged(ch(...parts))) wrong.push(cp.toString(16));
      for (let s = 0; s < 11172; s++) {
        const lv = 0xac00 + s - (s % 28);
        const pair = s % 28 === 0 ? ch(0x1100 + Math.floor(s / 588), 0x1161 + Math.floor((s % 588) / 28)) : ch(lv, 0x11a7 + (s % 28));
        if (passesQuickCheck(pair)) wrong.push(`hangul ${s}`);
      }
      expect(wrong).toEqual([]);
    });

    it("never passes a starter followed by anything it can compose with, decomposed or not", () => {
      // Composition needs a second code point that is, or decomposes to start with, a composition's second element.
      const followers = [...new Set([...decompositions.keys(), ...seconds])];
      const wrong: string[] = [];
      for (const first of firsts) {
        for (const follower of followers) {
          const text = ch(first, follower);
          if (passesQuickCheck(text) && !unchanged(text)) wrong.push(`${first.toString(16)} ${follower.toString(16)}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    it("passes every starter followed by any passing mark, and NFC leaves them as they are", () => {
      const marks: number[] = [];
      for (let cp = 0x300; cp < 0x110000; cp++) if (scalar(cp) && combiningClass(cp) !== 0 && passesQuickCheck(ch(cp))) marks.push(cp);
      expect(marks.length).toBeGreaterThan(500);
      const wrong: string[] = [];
      let passed = 0;
      for (const first of [...firsts, 0x41, 0x4e00, 0x1f600]) {
        for (const mark of marks) {
          if (!passesQuickCheck(ch(first, mark))) continue;
          passed++;
          if (!unchanged(ch(first, mark))) wrong.push(`${first.toString(16)} ${mark.toString(16)}`);
        }
      }
      expect(wrong).toEqual([]);
      expect(passed).toBeGreaterThan(100_000);
    });

    it("leaves random text over the passing alphabet as it is whenever it passes", () => {
      const next = rng(2025);
      const alphabet: number[] = [];
      for (let cp = 0x20; cp < 0x30000; cp += 7) if (scalar(cp) && passesQuickCheck(ch(cp))) alphabet.push(cp);
      alphabet.push(...firsts, 0x301, 0x316, 0x345, 0x5b0, 0x93c);
      let passed = 0;
      for (let i = 0; i < 100_000; i++) {
        const text = ch(...Array.from({ length: next(8) + 1 }, () => alphabet[next(alphabet.length)]!));
        if (!passesQuickCheck(text)) continue;
        passed++;
        if (!unchanged(text)) throw new Error(`passes but changes: ${codePoints(text).map((cp) => cp.toString(16)).join(" ")}`);
      }
      expect(passed).toBeGreaterThan(10_000);
    });

    it("decides every resolvable Maybe after every code point that passes alone: exactly where the rule applies", () => {
      expect(RESOLVABLE.filter((cp) => combiningClass(cp) === 0).length).toBe(81);
      expect(RESOLVABLE.filter((cp) => combiningClass(cp) !== 0).length).toBe(39);
      const befores: number[] = [];
      for (let cp = 0; cp < 0x10000; cp++) if (scalar(cp) && passesQuickCheck(ch(cp))) befores.push(cp);
      for (const cp of [...firsts, ...RESOLVABLE, 0x1f600, 0x20000, 0x1d15e, 0x11347]) if (cp >= 0x10000 && passesQuickCheck(ch(cp))) befores.push(cp);
      const wrong: string[] = [];
      let resolved = 0;
      for (const before of befores) {
        for (const maybe of RESOLVABLE) {
          const text = ch(before, maybe);
          const passes = passesQuickCheck(text);
          if (passes) resolved++;
          // Where the rule applies, the check is exact; elsewhere a Maybe fails, as before.
          const want = decidable(before, maybe) ? unchanged(text) : false;
          if (passes !== want) wrong.push(`${before.toString(16)} ${maybe.toString(16)}`);
        }
      }
      expect(wrong.slice(0, 20)).toEqual([]);
      expect(resolved).toBeGreaterThan(5_000_000);
    }, 120_000);

    it("never passes seeded text through a Maybe that NFC changes, over first elements, jamo, syllables and marks", () => {
      const next = rng(1515);
      const pools = [[...firsts], RESOLVABLE, [0x1100, 0x1101, 0xac00, 0xac01, 0xb098, 0x113c2, 0x1611e, 0x16129, 0x16d67], [0x61, 0x78, 0x921, 0xb95, 0x1e0b], [0x301, 0x316, 0x345, 0x93c]];
      let throughMaybe = 0;
      let failsOnPair = 0;
      for (let i = 0; i < 200_000; i++) {
        const points = Array.from({ length: next(5) + 2 }, () => {
          const pool = pools[next(pools.length)]!;
          return pool[next(pool.length)]!;
        });
        const text = ch(...points);
        const same = unchanged(text);
        if (passesQuickCheck(text)) {
          if (!same) throw new Error(`passes but changes: ${points.map((cp) => cp.toString(16)).join(" ")}`);
          if (points.some((cp) => RESOLVABLE.includes(cp))) throughMaybe++;
        } else if (!same && points.every((cp) => passesQuickCheck(ch(cp)))) failsOnPair++;
      }
      // About 85,000 and 3,300 at the pinned version: enough that a rule that never resolves, or always does, would show.
      expect(throughMaybe).toBeGreaterThan(40_000);
      expect(failsOnPair).toBeGreaterThan(2_000);
    }, 60_000);

    it("charges composed text by its decomposed length, beyond its units", () => {
      // 31 copies of U+1F82, four code points each, and a mark: 32 units, 125 decomposed code points, 8 blocks.
      const greek = `${ch(0x1f82).repeat(31)}${ch(0x301)}`;
      expect(decomposedLength(greek)).toBe(125);
      expect(complex(`T([#${id("t")}])`, greek)).toBe(8);
      // Two LV syllables per final jamo that composes with the last: 48 units, 95 code points, 6 blocks.
      const syllables = `${ch(0xac00).repeat(47)}${ch(0x11a8)}`;
      expect(complex(`T([#${id("t")}])`, syllables)).toBe(6);
      // A supplementary singleton and an excluded composite count what they decompose to; U+FA6C is one unit, one code point.
      expect(decomposedLength(ch(0x1d15e, 0x958, 0xfa6c))).toBe(2 + 2 + 1);
    });

    it("pays in two charges only when decomposition adds blocks, and the two add up to the larger count's blocks", () => {
      const paid = (text: string) => {
        const charges: number[] = [];
        nfc(text, (blocks) => charges.push(blocks));
        return charges;
      };
      expect(paid(STAYS)).toEqual([complexBlocks(STAYS.length)]);
      expect(paid(`${ch(0x1f82).repeat(31)}${ch(0x301)}`)).toEqual([2, 6]);
      // 16 units decomposing to 17 code points: one more block.
      expect(paid(`${"a".repeat(14)}${ch(0xe9, 0x301)}`)).toEqual([1, 1]);
    });

    it("passes ordinary text in many scripts, so it pays only plain text fuel", () => {
      const indic = ["தமிழ் காலை", "বাংলা", "മലയാളം", "ಕನ್ನಡ ಕೂಟ", "తెలుగు", "ଓଡ଼ିଆ", "සිංහල ක්", "बड़ा पढ़ना"];
      for (const text of ["plain", "Café", "Привет мир", "Γειά σου", "漢字文化圏", SYLLABLES, ch(0x1f600, 0x1f389), "ا ب ت", "עברית", ch(0x0915, 0x093f), ...indic]) {
        expect(passesQuickCheck(text), text).toBe(true);
        expect(complex(`LEN(UPPER([#${id("t")}]))`, text), text).toBe(0);
      }
    });

    it("charges complex text at each normalization point, per started block of 16 units", () => {
      const blocks = textBlocks(STAYS.length);
      // T converts nothing: only the read pays.
      expect(complex(`T([#${id("t")}])`, STAYS)).toBe(blocks);
      // LEN: the read, then its argument.
      expect(complex(`LEN([#${id("t")}])`, STAYS)).toBe(2 * blocks);
      // UPPER: the read, its argument, and the text it produces.
      expect(complex(`UPPER([#${id("t")}])`, STAYS)).toBe(3 * blocks);
      // A comparison reads each side, and folds each: normalize, fold, normalize.
      expect(complex(`[#${id("t")}]=[#${id("t")}]`, STAYS)).toBe(2 * blocks + 2 * 2 * blocks);
      // A literal is normalized at setup, outside the cell; LEN's argument still pays.
      expect(one(`LEN("${STAYS}")`, "").units.complexTextPer16).toBe(blocks);
      // Text that composes on reading pays once; after that it passes.
      expect(complex(`UPPER([#${id("t")}])`, MARKS)).toBe(textBlocks(MARKS.length));
    });

    it("charges a person name when it is read", () => {
      const read = cells({ f: `[#${id("p")}]` }, { [id("p")]: [STAYS, "Ann"] })("f");
      expect(read.units.complexTextPer16).toBe(textBlocks(STAYS.length));
    });

    it("leaves views uncharged and still matches decomposed text", () => {
      expect(findFolded(ch(0x65, 0x301), "CAFÉ")).toBe(4);
      expect(foldKey(ch(0x1fb3), UNCHARGED)).toBe(foldKey(ch(0x3b1, 0x345), UNCHARGED));
    });
  });

  describe("negative", () => {
    it("maps a lone surrogate to U+FFFD, as decoding does, and leaves nothing behind for the next call", () => {
      const same = (cp: number) => cp;
      expect(mapCodePoints("a\ud800b", same)).toBe("a\ufffdb");
      expect(mapCodePoints("\udc00\ud800", same)).toBe("\ufffd\ufffd");
      expect(mapCodePoints("x\ud83d", same)).toBe("x\ufffd");
      expect(mapCodePoints("ab", same)).toBe("ab");
      // A leading U+FEFF is text, not a byte-order mark: it survives, and it keeps a fold key apart.
      expect(mapCodePoints("\ufeffabc", upperCodePoint)).toBe("\ufeffABC");
      expect(mapCodePoints("\ufeff", same)).toBe("\ufeff");
      expect(foldKey("\ufeffa", UNCHARGED)).not.toBe(foldKey("a", UNCHARGED));
    });

    it.each([
      ["Hangul V is never checked against a leading jamo", "if (isHangulV(cp)) return !(previous >= L_BASE && previous < L_BASE + L_COUNT);", ""],
      ["Hangul T is never checked against an LV syllable", "if (isHangulT(cp)) return !(previous >= S_BASE && previous < S_BASE + S_COUNT && (previous - S_BASE) % T_COUNT === 0);", ""],
      ["the previous code point is the unit, not the decoded pair", "    previous = cp;\n  }\n  return true;", "    previous = unit;\n  }\n  return true;"],
      ["the previous code point isn't updated after a resolved Maybe", "    previous = cp;\n  }\n  return true;", "    if (!maybeIndex.has(cp)) previous = cp;\n  }\n  return true;"],
      ["a mark resolves after a starter with a decomposition", "if (cc !== 0 && (previous < 0 || !isPlainStarter(previous))) return false;", "if (cc !== 0 && (previous < 0 || combiningClass(previous) !== 0)) return false;"],
      ["the composition table is ignored", "return COMPOSES[f * RESOLVABLE.length + m] === 0;", "return true;"],
      ["the inline composition lookup is ignored", "} else if (COMPOSES[f * RESOLVABLE.length + MAYBE_BMP[cp]!] === 1) return false;", "}"],
      ["the array-only path skips the plain-starter test for a mark", "(cc === 0 || PLAIN_STARTER_BMP[previous] === 1)) {", "true) {"],
    ])("the targeted texts catch this mutant: %s", (_name, from, to) => {
      expect(wrongPasses(mutant(from, to))).toBeGreaterThan(0);
    });

    it("the unmodified source passes the same targeted texts", () => {
      expect(wrongPasses(mutant("const UNSTABLE = 255;", "const UNSTABLE = 255;"))).toBe(0);
      expect(TARGETED.length).toBeGreaterThan(40_000);
    });

    it("charges too little if the decomposition scan undercounts, which the charge test would catch", () => {
      const undercounting = mutant("complexBlocks(Math.max(text.length, decomposedLength(text)))", "complexBlocks(text.length)");
      let blocks = 0;
      undercounting.nfc(`${ch(0x1f82).repeat(31)}${ch(0x301)}`, (paid) => (blocks += paid));
      expect(blocks).toBe(2);
      blocks = 0;
      nfc(`${ch(0x1f82).repeat(31)}${ch(0x301)}`, (paid) => (blocks += paid));
      expect(blocks).toBe(8);
    });

    it("does no slow-path work when the second charge aborts", () => {
      resetWork();
      let calls = 0;
      const second = () => {
        if (++calls === 2) throw new Error("out of fuel");
      };
      expect(() => nfc(`${ch(0x1f82).repeat(31)}${ch(0x301)}`, second)).toThrow("out of fuel");
      expect(calls).toBe(2);
      expect(WORK.complexUnits).toBe(0);
      // nfc's own count of what it was given, and nothing decoded after it.
      expect(WORK.textCodePoints).toBe(32);
    });

    it("would see decoding run before the charges, through the same count", () => {
      const text = `${ch(0x1f82).repeat(31)}${ch(0x301)}`;
      const late = mutant(
        "  const paid = complexBlocks(text.length);\n  charge(paid);\n  const extra = complexBlocks(Math.max(text.length, decomposedLength(text))) - paid;\n  if (extra > 0) charge(extra);\n  const decomposed: number[] = [];\n  for (const cp of codePoints(text)) decomposeInto(cp, decomposed);",
        "  const decomposed: number[] = [];\n  for (const cp of codePoints(text)) decomposeInto(cp, decomposed);\n  const paid = complexBlocks(text.length);\n  charge(paid);\n  const extra = complexBlocks(Math.max(text.length, decomposedLength(text))) - paid;\n  if (extra > 0) charge(extra);",
      );
      expect(() => late.nfc(text, () => { throw new Error("out of fuel"); })).toThrow("out of fuel");
      expect(late.work.textCodePoints).toBeGreaterThan(32);
    });

    it("fails a Maybe that composes with what precedes it, and a mark after a decomposable starter or another mark", () => {
      for (const text of [ch(0xb92, 0xbd7), ch(0xbc6, 0xbbe), ch(0x928, 0x93c), ch(0x1e0b, 0x323), ch(0x1eb9, 0x301), ch(0x78, 0x316, 0x301), ch(0x301), ch(0xac00, 0x301)]) {
        expect(passesQuickCheck(text), codePoints(text).map((cp) => cp.toString(16)).join(" ")).toBe(false);
      }
    });

    it("fails decomposed, reordered, excluded and singleton text", () => {
      for (const text of [ch(0x1100, 0x1161), ch(0x65, 0x301), ch(0x61, 0x301, 0x316), ch(0x958), ch(0x2126), ch(0x3b1, 0x313, 0x300, 0x345), ch(0x16d63, 0x16d68), ch(0x1138b, 0x113c7)]) {
        expect(passesQuickCheck(text), codePoints(text).join(" ")).toBe(false);
      }
    });

    it("fails a lone or reversed surrogate, which NFC replaces", () => {
      for (const text of ["a\ud800", "\udc00a", "\udc00\ud800", "\ud800"]) {
        expect(passesQuickCheck(text), JSON.stringify(text)).toBe(false);
        expect(nfc(text, UNCHARGED)).toContain("�");
      }
      expect(passesQuickCheck("😀")).toBe(true);
    });

    it("charges complex text before its slow path, so an abort leaves the work undone", () => {
      const text = ch(0x61, 0x345, 0x301, 0x316, 0x334).repeat(1000);
      const { units } = one(`LEN([#${id("t")}])`, text, Number.MAX_SAFE_INTEGER);
      // A budget that pays the read's text fuel but not its complex surcharge.
      const tight = FUEL_V1.costs.cell + FUEL_V1.costs.node + FUEL_V1.costs.propertyRead + textBlocks(text.length) * FUEL_V1.costs.textPer16CodePoints;
      resetWork();
      const aborted = one(`LEN([#${id("t")}])`, text, tight);
      expect(units.complexTextPer16).toBeGreaterThan(0);
      expect(aborted.cell).toMatchObject({ kind: "error", reason: "fuel" });
      expect(aborted.units.complexTextPer16).toBe(0);
      expect(WORK.complexUnits).toBe(0);
    });

    it("keeps nothing between cells: an aborted cell doesn't change what the next one pays", () => {
      const alone = cells({ g: `UPPER([#${id("t")}])` }, { [id("t")]: MARKS })("g");
      const after = cells({ f: `REPT([#${id("t")}];1000)`, g: `UPPER([#${id("t")}])` }, { [id("t")]: MARKS }, 2_000);
      expect(after("f").cell).toMatchObject({ reason: "fuel" });
      expect(after("g").units).toEqual(alone.units);
    });
  });

  describe("edge cases", () => {
    it("maps text in one pass exactly as decoding, mapping and encoding would, at any length and across the planes", () => {
      const next = rng(31);
      const pool = [0xfeff, 0x41, 0x61, 0xdf, 0x3a3, 0x1e9e, 0x10400, 0x1f600, 0x1d400, 0xffff, 0x10ffff, 0x301];
      const shifts = [(cp: number) => cp, upperCodePoint, lowerCodePoint, foldCodePoint, (cp: number) => (cp === 0x41 ? 0x1f600 : cp)];
      for (const length of [0, 1, 2, 4095, 4096, 4097, 40_000]) {
        const text = ch(...Array.from({ length }, () => pool[next(pool.length)]!));
        for (const map of shifts) expect(mapCodePoints(text, map)).toBe(fromCodePoints(codePoints(text).map(map)));
      }
    });

    it("decides a Maybe at the start of text by its class, and above the BMP by the decoded pair", () => {
      expect(passesQuickCheck(ch(0xbbe))).toBe(true);
      expect(passesQuickCheck(ch(0x301))).toBe(false);
      expect(passesQuickCheck(ch(0x11131, 0x11127))).toBe(false);
      expect(unchanged(ch(0x11131, 0x11127))).toBe(false);
      expect(passesQuickCheck(ch(0x11127))).toBe(true);
      // U+1611E is itself a resolvable Maybe and the first element of a composition with the next one.
      expect(passesQuickCheck(ch(0x1611e, 0x1611e))).toBe(unchanged(ch(0x1611e, 0x1611e)));
      expect(passesQuickCheck(`a${ch(0x1611e, 0x1611f)}`)).toBe(unchanged(`a${ch(0x1611e, 0x1611f)}`));
    });

    it("sorts runs of marks of any length and order, as a stable sort by class", () => {
      const next = rng(77);
      const marks = [0x300, 0x301, 0x316, 0x334, 0x5b0, 0x5b1, 0x93c, 0x1dce, 0x302, 0x323];
      for (const length of [1, 2, 15, 16, 17, 31, 32, 33, 64, 5000]) {
        const run = Array.from({ length }, () => marks[next(marks.length)]!);
        const expected = run.map((cp, i) => [cp, i] as const).sort((x, y) => combiningClass(x[0]) - combiningClass(y[0]) || x[1] - y[1]).map(([cp]) => cp);
        expect(codePoints(nfcFull(ch(0x2e, ...run)))).toEqual([0x2e, ...expected]);
      }
    });

    it("passes empty text and everything below U+0300, which is already NFC", () => {
      expect(passesQuickCheck("")).toBe(true);
      for (let cp = 0; cp < 0x300; cp++) expect(passesQuickCheck(ch(cp))).toBe(true);
    });

    it("passes every precomposed Hangul syllable, and fails a vowel after a leading jamo or a final after an LV syllable", () => {
      for (let cp = 0xac00; cp < 0xd7a4; cp++) expect(passesQuickCheck(ch(cp))).toBe(true);
      for (let v = 0x1161; v < 0x1176; v++) {
        expect(passesQuickCheck(ch(v))).toBe(true);
        expect(passesQuickCheck(ch(0x61, v))).toBe(true);
        for (let l = 0x1100; l < 0x1113; l++) expect(passesQuickCheck(ch(l, v))).toBe(false);
      }
      for (let t = 0x11a8; t < 0x11c3; t++) {
        expect(passesQuickCheck(ch(t))).toBe(true);
        expect(passesQuickCheck(ch(0xac01, t))).toBe(true); // LVT
        expect(passesQuickCheck(ch(0x1100, t))).toBe(true);
        expect(passesQuickCheck(ch(0xac00, t))).toBe(false); // LV
        expect(passesQuickCheck(ch(0xd788, t))).toBe(false); // the last LV
      }
    });

    it("checks combining-class order across a supplementary mark", () => {
      // U+101FD (class 220) then U+0305 (230) is in order and NFC; the reverse falls, and NFC reorders it.
      expect(passesQuickCheck(ch(0x61, 0x101fd, 0x305))).toBe(true);
      expect(unchanged(ch(0x61, 0x101fd, 0x305))).toBe(true);
      expect(passesQuickCheck(ch(0x61, 0x305, 0x101fd))).toBe(false);
      expect(unchanged(ch(0x61, 0x305, 0x101fd))).toBe(false);
    });

    it("charges one block for one complex unit, and none for plain text of any length", () => {
      expect(complex(`T([#${id("t")}])`, ch(0x301))).toBe(1);
      expect(complex(`T([#${id("t")}])`, "a".repeat(32_000))).toBe(0);
      expect(complex(`T([#${id("t")}])`, `${"a".repeat(31_999)}${ch(0x301)}`)).toBe(2000);
    });

    it("charges the same on every call, whatever ran before", () => {
      const first = one(`UPPER([#${id("t")}])`, MARKS).units;
      one(`LOWER([#${id("t")}])`, SYLLABLES);
      expect(one(`UPPER([#${id("t")}])`, MARKS).units).toEqual(first);
    });
  });
});
