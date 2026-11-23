import { describe, expect, it } from "vitest";
import { displayText, rewriteRefs, toDisplay, toStored, validateStored, type PropertyContext, type Segment } from "./forms.ts";
import { LIMITS, MAX_STORED_UNITS } from "./limits.ts";
import { rng } from "./testing.ts";

const ch = (codePoint: number) => String.fromCodePoint(codePoint);
const pid = (c: string) => `p_${c.repeat(22)}`;
const [A, B, C, D, M] = [pid("A"), pid("B"), pid("C"), pid("D"), pid("M")] as [string, string, string, string, string];
const props: PropertyContext = [
  { id: A, name: "Price", state: "live" },
  { id: B, name: "Unit price", state: "live" },
  { id: C, name: "#Tag]", state: "live" },
  { id: D, name: "Gone", state: "deleted" },
  { id: pid("T"), name: null, state: "tombstone" },
];
const text = (value: string): Segment => ({ t: "text", text: value });
const ref = (id: string): Segment => ({ t: "ref", id, label: "stale", status: "bound" });
const save = (source: string, properties: PropertyContext = props, previous = "") => toStored([text(source)], properties, previous);
const stored = (source: string, properties: PropertyContext = props, previous = "") => {
  const result = save(source, properties, previous);
  if (!result.ok) throw new Error(result.errors.map((e) => e.code).join());
  return result.source;
};
const firstCode = (result: { ok: boolean; errors?: { code: string }[] }) => (result.ok ? undefined : result.errors![0]!.code);
const valid = (source: string, previous = "", languageVersion = 1, properties = props) => validateStored({ languageVersion, source }, properties, previous);

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

describe("stored and display forms", () => {
  describe("positive", () => {
    it("stores names as ids and keeps layout", () => {
      expect(stored("  [Price]  *\n [Unit price] ")).toBe(`  [#${A}]  *\n [#${B}] `);
    });

    it("rewrites comma separators to semicolons, and only those", () => {
      expect(stored('SUM(1,"a,b",[Price])')).toBe(`SUM(1;"a,b";[#${A}])`);
    });

    it("leaves references inside strings alone", () => {
      expect(stored('"[Price]"&[Price]')).toBe(`"[Price]"&[#${A}]`);
    });

    it("resolves by case-insensitive match when unique", () => {
      expect(stored("[unit PRICE]")).toBe(`[#${B}]`);
    });

    it("resolves escaped names", () => {
      expect(stored("[##Tag]]]")).toBe(`[#${C}]`);
    });

    it("matches names after NFC on both sides", () => {
      const props2: PropertyContext = [{ id: A, name: "Cafe".concat(ch(0x301)), state: "live" }];
      expect(stored("[Café]", props2)).toBe(`[#${A}]`);
      expect(stored(`[Cafe${ch(0x301)}]`, [{ id: A, name: "Café", state: "live" }])).toBe(`[#${A}]`);
    });

    it("displays bound names, with deleted and missing ids as ids", () => {
      expect(toDisplay(`[#${A}]+[#${D}]*[#${M}]`, props)).toEqual([
        { t: "ref", id: A, label: "[Price]", status: "bound" },
        text("+"),
        { t: "ref", id: D, label: `[#${D}]`, status: "deleted" },
        text("*"),
        { t: "ref", id: M, label: `[#${M}]`, status: "missing" },
      ]);
    });

    it("treats a tombstone as deleted", () => {
      expect(toDisplay(`[#${pid("T")}]`, props)[0]).toMatchObject({ status: "deleted" });
    });

    it("renders display text with escapes", () => {
      expect(displayText(toDisplay(`1+[#${C}]`, props), props)).toBe("1+[##Tag]]]");
    });

    it("stored to display to stored is the identity for all three statuses", () => {
      const source = `  [#${A}] + [#${D}]  * [#${M}] & "[#${A}]"`;
      expect(toStored(toDisplay(source, props), props, source)).toMatchObject({ ok: true, source });
    });

    it("displayed text saves back to the same ids", () => {
      const source = `[#${A}]+[#${B}]-[#${C}]`;
      expect(stored(displayText(toDisplay(source, props), props))).toBe(source);
    });

    it("keeps each chip on its id when two columns swap names during a draft", () => {
      const before: PropertyContext = [{ id: A, name: "X", state: "live" }, { id: B, name: "Y", state: "live" }];
      const draft = toDisplay(`[#${A}]-[#${B}]`, before);
      const after: PropertyContext = [{ id: A, name: "Y", state: "live" }, { id: B, name: "X", state: "live" }];
      expect(toStored(draft, after, `[#${A}]-[#${B}]`)).toMatchObject({ ok: true, source: `[#${A}]-[#${B}]` });
      expect(displayText(draft, after)).toBe("[Y]-[X]");
    });

    it("merges split text before lexing", () => {
      expect(toStored([text("SU"), text("M(1,2)")], props, "")).toMatchObject({ ok: true, source: "SUM(1;2)" });
      expect(toStored([text("[Unit "), text("price]")], props, "")).toMatchObject({ ok: true, source: `[#${B}]` });
      expect(toStored([text("1"), text("2")], props, "")).toMatchObject({ ok: true, source: "12" });
    });

    it("validates good stored formulas", () => {
      expect(valid("")).toEqual({ ok: true });
      expect(valid(`SUM([#${A}];1)`)).toEqual({ ok: true });
      expect(valid(`[#${D}]+1`)).toEqual({ ok: true });
      expect(valid(`[#${M}]+1`, `[#${M}]`)).toEqual({ ok: true });
    });

    it("rewrites ids simultaneously, so a swap works", () => {
      expect(rewriteRefs(`[#${A}]+[#${B}]`, new Map([[A, B], [B, A]]))).toEqual({ ok: true, source: `[#${B}]+[#${A}]` });
    });

    it("leaves unmapped ids, layout and strings alone", () => {
      expect(rewriteRefs(` [#${A}] + [#${C}] & "[#${A}]"`, new Map([[A, B]]))).toEqual({ ok: true, source: ` [#${B}] + [#${C}] & "[#${A}]"` });
    });

    it("duplicates a formula with deleted and missing references using the old source", () => {
      const source = `[#${A}]*[#${D}]+[#${M}]`;
      const copyProps: PropertyContext = [{ id: B, name: "Price", state: "live" }];
      const rewritten = rewriteRefs(source, new Map([[A, B]]));
      if (!rewritten.ok) throw new Error("rewrite failed");
      expect(validateStored({ languageVersion: 1, source: rewritten.source }, copyProps, source)).toEqual({ ok: true });
      expect(validateStored({ languageVersion: 1, source: rewritten.source }, copyProps, "")).toMatchObject({ ok: false });
      expect(toDisplay(rewritten.source, copyProps).filter((s) => s.t === "ref").map((s) => (s as { status: string }).status)).toEqual(["bound", "missing", "missing"]);
    });
  });

  describe("negative", () => {
    it.each([
      ["[Nope]", "unresolved-name"],
      [`[#${M}]`, "unknown-id"],
      ["1+", "unexpected-end"],
      ["[Price", "unterminated-reference"],
      ["[Gone]", "unresolved-name"],
      [`"${"a"}`, "unterminated-string"],
    ])("refuses to store %s", (source, code) => {
      expect(firstCode(save(source))).toBe(code);
    });

    it("reports an ambiguous name with candidates", () => {
      const twice: PropertyContext = [{ id: A, name: "X", state: "live" }, { id: B, name: "X", state: "live" }];
      const result = save("[X]", twice);
      expect(result).toMatchObject({ ok: false, errors: [{ code: "ambiguous-name", params: { candidates: `${A},${B}` } }] });
    });

    it("reports an ambiguous case-insensitive match", () => {
      const pair: PropertyContext = [{ id: A, name: "Name", state: "live" }, { id: B, name: "NAME", state: "live" }];
      expect(firstCode(save("[name]", pair))).toBe("ambiguous-name");
      expect(stored("[Name]", pair)).toBe(`[#${A}]`);
    });

    it("refuses a chip with a foreign or malformed id, even with a forged status", () => {
      expect(firstCode(toStored([{ t: "ref", id: M, label: "[x]", status: "bound" }], props, ""))).toBe("unknown-id");
      expect(firstCode(toStored([{ t: "ref", id: "x]+[#y", label: "", status: "bound" }], props, ""))).toBe("unknown-id");
    });

    it("allows a missing id only when it's a reference token in the previous source", () => {
      expect(stored(`[#${M}]+1`, props, `[#${M}]`)).toBe(`[#${M}]+1`);
      expect(firstCode(save(`[#${M}]+1`, props, `"[#${M}]"`))).toBe("unknown-id");
      expect(firstCode(save(`[#${M}]+1`, props, "not valid ("))).toBe("unknown-id");
    });

    it("rejects a chip inside an open string", () => {
      expect(firstCode(toStored([text('"Total: '), ref(A), text('"')], props, ""))).toBe("unterminated-string");
    });

    it("never lets text combine with a chip into another token", () => {
      for (const segments of [
        [text("[["), ref(A)],
        [text("["), ref(A), text("]")],
        [ref(A), text("]]")],
        [text("SUM"), ref(A), text("(1)")],
        [text("1"), ref(A)],
        [ref(A), ref(B)],
      ]) {
        expect(toStored(segments, props, "").ok, JSON.stringify(segments)).toBe(false);
      }
    });

    it.each([
      ["a comma", "SUM(1,2)", "comma-in-stored"],
      ["a name", "[Price]", "name-in-stored"],
      ["an unknown id", `[#${M}]`, "unknown-id"],
      ["an unknown function", "NOPE(1)", "unknown-function"],
      ["a wrong arity", "ABS()", "arity"],
      ["TRUE with an argument", "TRUE(1)", "arity"],
      ["bad syntax", "1+", "unexpected-end"],
    ])("validateStored rejects %s", (_label, source, code) => {
      expect(firstCode(valid(source))).toBe(code);
    });

    it("rejects an empty formula at another version and a version from the future", () => {
      expect(firstCode(valid("", "", 2))).toBe("language-version");
      expect(firstCode(valid("1", "", 2))).toBe("language-version");
    });

    it.each([
      ["a malformed target", `[#${A}]`, new Map([[A, "x]+[#y"]]), "unknown-id"],
      ["a malformed unused target", "1", new Map([[M, "bad"]]), "unknown-id"],
      ["unparseable source", "1+", new Map(), "unexpected-end"],
      ["a comma", "SUM(1,2)", new Map(), "comma-in-stored"],
      ["a name reference", "[Price]", new Map(), "name-in-stored"],
    ])("rewriteRefs refuses %s with no output", (_label, source, map, code) => {
      const result = rewriteRefs(source, map);
      expect(firstCode(result)).toBe(code);
      expect(result).not.toHaveProperty("source");
    });

    it("leaves frozen inputs unchanged after failures", () => {
      const frozen = deepFreeze(structuredClone(props) as PropertyEntryList);
      const copy = structuredClone(frozen);
      const map = deepFreeze(new Map([[A, "bad"]]));
      const segments = deepFreeze([text("[Nope]+"), ref(M)]);
      expect(toStored(segments, frozen, "").ok).toBe(false);
      expect(validateStored({ languageVersion: 1, source: "[Nope]" }, frozen, "").ok).toBe(false);
      expect(rewriteRefs(`[#${A}]`, map).ok).toBe(false);
      expect(frozen).toEqual(copy);
      expect(map.get(A)).toBe("bad");
      expect(segments).toEqual([text("[Nope]+"), ref(M)]);
    });
  });

  describe("edge cases", () => {
    it("handles the empty formula everywhere", () => {
      expect(toDisplay("", props)).toEqual([]);
      expect(displayText([], props)).toBe("");
      expect(toStored([], props, "")).toEqual({ ok: true, source: "", warnings: [] });
      expect(toStored([text("")], props, "")).toMatchObject({ ok: true, source: "" });
      expect(toStored([text(" \n\t"), text("  ")], props, "")).toMatchObject({ ok: true, source: "" });
      expect(rewriteRefs("", new Map())).toEqual({ ok: true, source: "" });
    });

    it("doesn't treat a non-breaking space as clearing the field", () => {
      expect(firstCode(save(ch(0xa0)))).toBe("typographic-character");
    });

    it("rejects a lone =", () => {
      expect(firstCode(save("="))).toBe("empty-expression");
      expect(firstCode(valid("="))).toBe("empty-expression");
    });

    it("prints [#id] when a name isn't unique after NFC, can't be written, or starts odd but is writable", () => {
      const nfc: PropertyContext = [{ id: A, name: "Café", state: "live" }, { id: B, name: "Cafe".concat(ch(0x301)), state: "live" }];
      expect(displayText([ref(A)], nfc)).toBe(`[#${A}]`);
      expect(displayText([ref(A)], [{ id: A, name: `a${ch(0x200b)}b`, state: "live" }])).toBe(`[#${A}]`);
      expect(displayText([ref(A)], [{ id: A, name: "", state: "live" }])).toBe(`[#${A}]`);
      expect(displayText([ref(A)], [{ id: A, name: "x\ny", state: "live" }])).toBe(`[#${A}]`);
      expect(displayText([ref(A)], [{ id: A, name: "]".repeat(256), state: "live" }])).toBe(`[${"]]".repeat(256)}]`);
      expect(displayText([ref(A)], [{ id: A, name: "$ amount", state: "live" }])).toBe("[$ amount]");
      expect(displayText([ref(A)], [{ id: A, name: null, state: "live" }])).toBe(`[#${A}]`);
    });

    it("ignores deleted properties when resolving and when checking uniqueness", () => {
      const both: PropertyContext = [{ id: D, name: "Price", state: "deleted" }, { id: A, name: "Price", state: "live" }];
      expect(stored("[Price]", both)).toBe(`[#${A}]`);
      expect(displayText([ref(A)], both)).toBe("[Price]");
    });

    it("folds final sigma and leaves multi-character lower-cases alone", () => {
      expect(stored("[ΣΑΣ]", [{ id: A, name: "σας", state: "live" }])).toBe(`[#${A}]`);
      const dotted = [{ id: A, name: `${ch(0x130)}x`, state: "live" }] as const;
      expect(stored(`[${ch(0x130)}X]`, dotted)).toBe(`[#${A}]`);
    });

    it("treats a property literally named like a reference as a name", () => {
      const weird: PropertyContext = [{ id: A, name: `[#${B}]`, state: "live" }, { id: B, name: "Other", state: "live" }];
      const display = displayText([ref(A)], weird);
      expect(display).toBe(`[[[#${B}]]]`);
      expect(stored(display, weird)).toBe(`[#${A}]`);
    });

    it("reports positions in the caller's segments, before merging", () => {
      const result = toStored([text("SU"), text("MX 1")], props, "");
      expect(result).toMatchObject({ ok: false, errors: [{ code: "bare-identifier", start: { segment: 0, offset: 0 }, end: { segment: 1, offset: 2 } }] });
    });

    it("gives a chip offsets 0 to 1", () => {
      const result = toStored([text("1+"), { t: "ref", id: M, label: "", status: "missing" }], props, "");
      expect(result).toMatchObject({ ok: false, errors: [{ code: "unknown-id", start: { segment: 1, offset: 0 }, end: { segment: 1, offset: 1 } }] });
    });

    it("reports a lone surrogate in a later text run", () => {
      const result = toStored([ref(A), text(`+${String.fromCharCode(0xd800)}`)], props, "");
      expect(result).toMatchObject({ ok: false, errors: [{ code: "ill-formed-unicode", start: { segment: 1, offset: 1 } }] });
    });

    it("maps warnings to segments", () => {
      const result = toStored([text("SUM(1"), text(",5)")], props, "");
      expect(result).toMatchObject({ ok: true, source: "SUM(1;5)", warnings: [{ code: "comma-between-numbers", start: { segment: 0, offset: 0 }, end: { segment: 1, offset: 3 } }] });
    });

    it("applies limits to segments: text units plus one per chip", () => {
      expect(toStored(Array.from({ length: 2 * LIMITS.references - 1 }, (_, i) => (i % 2 === 0 ? ref(A) : text("+"))), props, "").ok).toBe(true);
      expect(firstCode(toStored(Array.from({ length: 2 * LIMITS.references + 1 }, (_, i) => (i % 2 === 0 ? ref(A) : text("+"))), props, ""))).toBe("too-many-references");
      expect(firstCode(toStored([text("1".repeat(LIMITS.rawUnits + 1))], props, ""))).toBe("source-too-long");
      expect(firstCode(toStored([ref(A), text(`+"${"x".repeat(LIMITS.sourceUnits)}"`)], props, ""))).toBe("source-too-long");
    });

    it("the largest stored form fits the schema limit", () => {
      const id = `p_${"a".repeat(61)}`;
      const properties: PropertyContext = [{ id, name: "x", state: "live" }];
      const refs = Array(LIMITS.references).fill(`[#${id}]`).join("+");
      const counted = refs.length - LIMITS.references * (id.length + 2);
      const source = refs + " ".repeat(LIMITS.sourceUnits - counted);
      expect(source.length).toBeLessThanOrEqual(MAX_STORED_UNITS);
      expect(validateStored({ languageVersion: 1, source }, properties, "")).toEqual({ ok: true });
    });

    it("rewriteRefs: a map then its inverse restores the source when the range is disjoint", () => {
      const source = `[#${A}]+[#${B}]`;
      const forward = new Map([[A, C], [B, D]]);
      const back = new Map([[C, A], [D, B]]);
      const once = rewriteRefs(source, forward);
      if (!once.ok) throw new Error("failed");
      expect(once.source).toBe(`[#${C}]+[#${D}]`);
      expect(rewriteRefs(once.source, back)).toEqual({ ok: true, source });
    });

    it("rewriteRefs: chains don't cascade, and a non-injective map merges", () => {
      expect(rewriteRefs(`[#${A}]+[#${B}]`, new Map([[A, B], [B, C]]))).toEqual({ ok: true, source: `[#${B}]+[#${C}]` });
      expect(rewriteRefs(`[#${A}]+[#${B}]`, new Map([[A, C], [B, C]]))).toEqual({ ok: true, source: `[#${C}]+[#${C}]` });
    });

    it("rewriteRefs with an empty map changes nothing", () => {
      expect(rewriteRefs(`[#${A}] + 1`, new Map())).toEqual({ ok: true, source: `[#${A}] + 1` });
    });

    it("keeps text when stored source can't be scanned as references", () => {
      expect(toDisplay("just text (", props)).toEqual([text("just text (")]);
    });

    it.each([[125_000], [LIMITS.rawUnits]])("returns a diagnostic for a pasted %i single-character tokens", (count) => {
      for (const unit of ["+", "@"]) expect(firstCode(toStored([text(unit.repeat(count))], props, ""))).toBe("source-too-long");
      expect(firstCode(toStored([text("1+".repeat(count / 2))], props, ""))).toBe("source-too-long");
    });

    it("keeps end-of-input diagnostics inside their segment", () => {
      expect(toStored([text("1+")], props, "")).toMatchObject({ ok: false, errors: [{ start: { segment: 0, offset: 2 }, end: { segment: 0, offset: 2 } }] });
      expect(toStored([text("1+"), text("")], props, "")).toMatchObject({ ok: false, errors: [{ start: { segment: 1, offset: 0 }, end: { segment: 1, offset: 0 } }] });
      expect(toStored([text("("), ref(A)], props, "")).toMatchObject({ ok: false, errors: [{ start: { segment: 1, offset: 1 }, end: { segment: 1, offset: 1 } }] });
    });

    it("gives quick fixes on segments, as insertions around chips", () => {
      const result = toStored([text("-"), ref(A), text("^2")], props, "");
      expect(result).toMatchObject({
        ok: false,
        errors: [{
          code: "ambiguous-power",
          fixes: [
            { edits: [{ start: { segment: 0, offset: 0 }, text: "(" }, { start: { segment: 2, offset: 0 }, text: ")" }] },
            { edits: [{ start: { segment: 1, offset: 0 }, text: "(" }, { start: { segment: 2, offset: 2 }, text: ")" }] },
          ],
        }],
      });
    });

    it("gives the mixed-separator fix on segments", () => {
      const result = toStored([text("SUM("), ref(A), text(";2,3)")], props, "");
      expect(result).toMatchObject({ ok: false, errors: [{ code: "mixed-separators", fixes: [{ edits: [{ start: { segment: 2, offset: 2 }, end: { segment: 2, offset: 3 }, text: ";" }] }] }] });
    });

    it.each([[0], [-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]])("validateStored rejects language version %d", (languageVersion) => {
      expect(firstCode(valid("1+1", "", languageVersion))).toBe("language-version");
      expect(firstCode(valid("SUM(1)", "", languageVersion))).toBe("language-version");
    });

    it("refuses to write a resolved id with an invalid shape, which could split into two references", () => {
      for (const id of ["x", `${A}]+[#${B}`, `p_${"a".repeat(70)}`]) {
        const context: PropertyContext = [{ id, name: "Bad", state: "live" }];
        expect(firstCode(save("[Bad]+1", context))).toBe("unknown-id");
        expect(displayText([ref(id)], context)).toBe(`[#${id}]`);
      }
    });

    it("property test: 3,000 random stored formulas round-trip and stay idempotent", () => {
      const r = rng(21);
      const names = ["Price", "price", "a]b", "[x", "#h", "##", "😀", "$ x", ".A1", " s ", "x;y", `[#${A}]`, "Cafe", "CAFE"];
      const parts = ["+", "*", " ", "\n", "(1)", '"[#x]"', '","', "1", "SUM(1;2)"];
      let refs = 0;
      for (let run = 0; run < 3_000; run++) {
        const properties: PropertyEntry[] = [];
        const ids: string[] = [];
        for (let i = 0; i < 6; i++) {
          const id = `p_${String(run).padStart(11, "0")}${String(i).padStart(11, "0")}`;
          ids.push(id);
          const state = (["live", "live", "live", "deleted", "tombstone"] as const)[r(5)]!;
          properties.push({ id, name: state === "tombstone" ? null : names[r(names.length)]!, state });
        }
        const missing = `p_${"z".repeat(22)}`;
        const count = 1 + r(4);
        const terms = Array.from({ length: count }, () => {
          refs++;
          const id = r(5) === 0 ? missing : ids[r(ids.length)]!;
          return `${" ".repeat(r(2))}[#${id}]${r(3) === 0 ? "\n" : ""}`;
        });
        const source = terms.join(["+", "*", "&"][r(3)]!) + (r(2) === 0 ? `&${parts[r(2) === 0 ? 5 : 6]}` : "");
        const display = toDisplay(source, properties);
        expect(toStored(display, properties, source)).toMatchObject({ ok: true, source });
        const shown = displayText(display, properties);
        const typed = toStored([text(shown)], properties, source);
        if (!typed.ok) throw new Error(`${shown}: ${typed.errors[0]!.code}`);
        expect(typed.source).toBe(source);
        const again = toStored(toDisplay(typed.source, properties), properties, typed.source);
        expect(again).toMatchObject({ ok: true, source: typed.source });
      }
      expect(refs).toBeGreaterThan(5_000);
    });
  });
});

type PropertyEntry = { id: string; name: string | null; state: "live" | "deleted" | "tombstone" };
type PropertyEntryList = PropertyEntry[];
