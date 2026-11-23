import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits.ts";
import { parseFormula, parseWithStats } from "./parser.ts";
import { print, references } from "./print.ts";
import { rng, sexpr, withoutParens } from "./testing.ts";
import type { DiagnosticCode, Fix, Node } from "./tree.ts";

const ch = (codePoint: number) => String.fromCodePoint(codePoint);
const NUL = ch(0);
const ID = `p_${"a".repeat(22)}`;

function tree(source: string): Node {
  const result = parseFormula(source);
  if (!result.ok) throw new Error(`${source}: ${result.errors.map((e) => e.code).join(", ")}`);
  return result.tree!;
}
const parsed = (source: string) => sexpr(tree(source));
function code(source: string): DiagnosticCode | undefined {
  const result = parseFormula(source);
  return result.ok ? undefined : result.errors[0]!.code;
}
function applyFix(source: string, fix: Fix): string {
  let out = source;
  for (const edit of [...fix.edits].sort((a, b) => b.span.start - a.span.start)) out = out.slice(0, edit.span.start) + edit.text + out.slice(edit.span.end);
  return out;
}
const noSpans = (value: unknown) => JSON.parse(JSON.stringify(value, (key, v) => (key === "span" ? undefined : v))) as unknown;

describe("parser", () => {
  describe("positive", () => {
    it.each([
      ["1", "1"],
      ["1.5", "1.5"],
      [".5", ".5"],
      ["1e5", "1e5"],
      ["1E+5", "1E+5"],
      ["2.5e-3", "2.5e-3"],
      ['"a"', '"a"'],
      ['"a""b"', '"a\\"b"'],
      ['""', '""'],
      ["TRUE", "TRUE"],
      ["false", "FALSE"],
      ["True()", "TRUE"],
      ["FALSE()", "FALSE"],
      ["#N/A", "#N/A"],
      ["#DIV/0!", "#DIV/0!"],
      ["#VALUE!", "#VALUE!"],
      ["#REF!", "#REF!"],
      ["#NAME?", "#NAME?"],
      ["#NUM!", "#NUM!"],
      ["[Price]", '@"Price"'],
      ["[Unit price]", '@"Unit price"'],
      [`[#${ID}]`, `#"${ID}"`],
      ["[##x]", '@"#x"'],
      ["[###]", '@"##"'],
      ["[##]", '@"#"'],
      ["[]]]", '@"]"'],
      ["[[[]", '@"["'],
      ["[a]][[b]", '@"a][b"'],
      ["[##p_aaaaaaaaaaaaaaaaaaaaaa]", '@"#p_aaaaaaaaaaaaaaaaaaaaaa"'],
      ["[.A1]", '@".A1"'],
      ["[$ amount]", '@"$ amount"'],
    ])("reads %s", (source, expected) => {
      expect(parsed(source)).toBe(expected);
    });

    it.each([
      ["1+2*3", "(+ 1 (* 2 3))"],
      ["(1+2)*3", "(* (paren (+ 1 2)) 3)"],
      ["1-2-3", "(- (- 1 2) 3)"],
      ["8/4/2", "(/ (/ 8 4) 2)"],
      ['1+2&3', '(& (+ 1 2) 3)'],
      ["1&2=3", "(= (& 1 2) 3)"],
      ["2*3^2", "(* 2 (^ 3 2))"],
      ["5%", "(% 5)"],
      ["5%%", "(% (% 5))"],
      ["-5%", "(% (neg 5))"],
      ["2^50%", "(^ 2 (% 50))"],
      ["2%^2", "(^ (% 2) 2)"],
      ["2^-1", "(^ 2 (neg 1))"],
      ["(-2)^2", "(^ (paren (neg 2)) 2)"],
      ["-(2^2)", "(neg (paren (^ 2 2)))"],
      ["(2^3)^2", "(^ (paren (^ 2 3)) 2)"],
      ["--1", "(neg (neg 1))"],
      ["- -1", "(neg (neg 1))"],
      ["+-1", "(pos (neg 1))"],
      ["1--1", "(- 1 (neg 1))"],
      ["1=1", "(= 1 1)"],
      ["1<>2", "(<> 1 2)"],
      ["1<=2", "(<= 1 2)"],
      ["1>=2", "(>= 1 2)"],
      ["(1=1)=TRUE", "(= (paren (= 1 1)) TRUE)"],
      ["=1=1", "(= 1 1)"],
      ["= 1", "1"],
      [" \t\r\n1 + 2\n", "(+ 1 2)"],
    ])("groups %s", (source, expected) => {
      expect(parsed(source)).toBe(expected);
    });

    it.each([
      ["f()", "(F)"],
      ["f(1)", "(F 1)"],
      ["f(1;2)", "(F 1 2)"],
      ["f(1,2)", "(F 1 2)"],
      ["f(;)", "(F _ _)"],
      ["f(1;)", "(F 1 _)"],
      ["f(;1)", "(F _ 1)"],
      ["f(;;)", "(F _ _ _)"],
      ["f(,)", "(F _ _)"],
      ["IF([a]>0;1;2)", '(IF (> @"a" 0) 1 2)'],
      ["f(g(1,2);h(3;4))", "(F (G 1 2) (H 3 4))"],
      ["a.b_c.d1(1)", "(A.B_C.D1 1)"],
      ["DB.HAS([a];1)", '(DB.HAS @"a" 1)'],
      ["TRUE(1)", "(TRUE 1)"],
      ["FALSE(;)", "(FALSE _ _)"],
      ["sum( 1 ; 2 )", "(SUM 1 2)"],
    ])("reads the call %s", (source, expected) => {
      expect(parsed(source)).toBe(expected);
    });

    it("records spans in UTF-16 units", () => {
      const node = tree('"😀"+[b]');
      expect(node.span).toEqual({ start: 0, end: 8 });
      if (node.k !== "binary") throw new Error("expected a binary node");
      expect(node.left.span).toEqual({ start: 0, end: 4 });
      expect(node.right.span).toEqual({ start: 5, end: 8 });
    });

    it("lists references in source order", () => {
      expect(references(tree(`[a]+f([b];[#${ID}]*-[c]%)`)).map((r) => r.key)).toEqual(["a", "b", ID, "c"]);
    });

    it.each([["1+2"], ["f(1;;[a])"], ['"x""y"&TRUE'], ["(-2)^2"], ["-1%%"], [".5e1"], ["#N/A"]])("prints %s and reads back the same tree", (source) => {
      const once = tree(source);
      expect(noSpans(tree(print(once)))).toEqual(noSpans(once));
    });

    it("prints with semicolons and each number's spelling", () => {
      expect(print(tree("f( .5 , 1E3 )"))).toBe("F(.5;1E3)");
    });

    it("warns about a comma call of bare numbers, which may be a decimal comma", () => {
      const result = parseFormula("SUM(1,5)");
      expect(result.ok && result.warnings.map((w) => w.code)).toEqual(["comma-between-numbers"]);
    });
  });

  describe("negative", () => {
    it.each<[string, DiagnosticCode]>([
      ["1.", "number-trailing-dot"],
      ["1.e5", "number-trailing-dot"],
      ["1e", "number-bad-exponent"],
      ["1e+", "number-bad-exponent"],
      ["1E-", "number-bad-exponent"],
      ["1e999", "number-overflow"],
      ["1e-999", "number-underflow"],
      ['"abc', "unterminated-string"],
      ['"a""', "unterminated-string"],
      [`"a${NUL}b"`, "nul-in-string"],
      ["==1", "double-equals"],
      ["1==2", "double-equals"],
      ["1=>2", "wrong-arrow"],
      ["abc", "bare-identifier"],
      ["a b", "bare-identifier"],
      ["SUM (1)", "space-before-paren"],
      ["1 2", "unexpected-token"],
      ["1+", "unexpected-end"],
      ["()", "unexpected-token"],
      ["(1", "expected-close-paren"],
      ["f(1", "expected-close-paren"],
      ["f(1 2)", "unexpected-token"],
      [")", "unexpected-token"],
      ["1;2", "unexpected-token"],
      ["1,2", "unexpected-token"],
      ["=", "empty-expression"],
      [" ", "empty-expression"],
      ["\n\t", "empty-expression"],
      ["= =1", "unexpected-token"],
      ["*1", "unexpected-token"],
      ["%", "unexpected-token"],
      [".", "unexpected-character"],
      [".5.5", "unexpected-token"],
      ["1..2", "number-trailing-dot"],
      ["A.(1)", "unexpected-character"],
      ["A..B(1)", "unexpected-character"],
      ["#", "unexpected-character"],
      ["#FOO!", "unexpected-character"],
      ["#NULL!", "unsupported-error-literal"],
      ["#n/a", "error-literal-case"],
      ["#Div/0!", "error-literal-case"],
      ["1:2", "reserved-syntax"],
      ["1!2", "reserved-syntax"],
      ["1~2", "reserved-syntax"],
      ["$$x", "reserved-syntax"],
      ["'label'", "reserved-syntax"],
      ["{1;2}", "reserved-syntax"],
      ["1|2", "reserved-syntax"],
      [`1${ch(0xa0)}+2`, "typographic-character"],
      [`${ch(0x201c)}a${ch(0x201d)}`, "typographic-character"],
      ["1@2", "unexpected-character"],
      ["😀", "unexpected-character"],
      ["[]", "empty-reference"],
      ["[a", "unterminated-reference"],
      ["[]]", "unterminated-reference"],
      ["[Qty + [Price]", "unterminated-reference"],
      ["[a\nb]", "unterminated-reference"],
      ["[a\rb]", "unterminated-reference"],
      [`[a${ch(0x85)}b]`, "unterminated-reference"],
      [`[a${ch(0x2028)}b]`, "unterminated-reference"],
      [`[a${ch(0x2029)}b]`, "unterminated-reference"],
      ["[#]", "bad-id-reference"],
      ["[#1]", "bad-id-reference"],
      ["[#Total]", "bad-id-reference"],
      ["[#p_abc]", "bad-id-reference"],
      [`[#p_${"a".repeat(21)}]`, "bad-id-reference"],
      [`[#p_${"a".repeat(62)}]`, "bad-id-reference"],
      [`[#P_${"a".repeat(22)}]`, "bad-id-reference"],
      [`[#p_${"a".repeat(21)} ]`, "bad-id-reference"],
      ["[a\tb]", "bad-reference-character"],
      [`[a${ch(0x200b)}b]`, "bad-reference-character"],
      [`[a${ch(0x202e)}b]`, "bad-reference-character"],
      [`[a${NUL}]`, "bad-reference-character"],
      [String.fromCharCode(0xd800), "ill-formed-unicode"],
      [`1+${String.fromCharCode(0xdc00)}`, "ill-formed-unicode"],
      [`"${String.fromCharCode(0xd83d)}x"`, "ill-formed-unicode"],
      ["1=2=3", "chained-comparison"],
      ["1=2<3", "chained-comparison"],
      ["-2^2", "ambiguous-power"],
      ["+2^2", "ambiguous-power"],
      ["-(2)^2", "ambiguous-power"],
      ["-2%^2", "ambiguous-power"],
      ["2*-3^2", "ambiguous-power"],
      ["1- -2^2", "ambiguous-power"],
      ["2^3^2", "chained-power"],
      ["2^-3^2", "chained-power"],
      ["f(1;2,3)", "mixed-separators"],
      ["f(1,2;3)", "mixed-separators"],
      ["f(;,)", "mixed-separators"],
    ])("rejects %j as %s", (source, expected) => {
      expect(code(source)).toBe(expected);
    });

    it.each([
      ["-2^2", ["(-2)^2", "-(2^2)"]],
      ["--2^2", ["(--2)^2", "--(2^2)"]],
      ["-2%^3", ["(-2%)^3", "-(2%^3)"]],
    ])("offers both readings of %s", (source, expected) => {
      const result = parseFormula(source);
      if (result.ok) throw new Error("expected a failure");
      const fixed = result.errors[0]!.fixes!.map((fix) => applyFix(source, fix));
      expect(fixed).toEqual(expected);
      for (const text of fixed) expect(parseFormula(text).ok).toBe(true);
    });

    it.each([
      ["1=2=3", "(1=2)=3"],
      ["2^3^2", "(2^3)^2"],
      ["abc", "[abc]"],
      ["SUM (1)", "SUM(1)"],
      ["#n/a", "#N/A"],
      ["1.", "1"],
      ["1=>2", "1>=2"],
      ["==1", "=1"],
      ["(1", "(1)"],
      ["f(1", "f(1)"],
      ['"a', '"a"'],
      ["[#1]", "[##1]"],
      ["f(1;2,3)", "f(1;2;3)"],
      ["f(1,2;3)", "f(1,2,3)"],
    ])("the quick fix turns %s into %s", (source, expected) => {
      const result = parseFormula(source);
      if (result.ok) throw new Error("expected a failure");
      const fixed = applyFix(source, result.errors[0]!.fixes![0]!);
      expect(fixed).toBe(expected);
      expect(parseFormula(fixed).ok).toBe(true);
    });

    it.each([
      ["a dotless i in an error literal", `#d${ch(0x131)}v/0!`, "unexpected-character"],
      ["a dotless i in upper-case context", `#D${ch(0x131)}V/0!`, "unexpected-character"],
    ])("rejects %s", (_label, source, expected) => {
      expect(code(source)).toBe(expected);
    });

    it("reports one problem for a number with both a trailing dot and a bad exponent, with no misleading fix", () => {
      const result = parseFormula("5.e");
      expect(result).toMatchObject({ ok: false, errors: [{ code: "number-trailing-dot" }] });
      expect(result.ok === false && result.errors).toHaveLength(1);
      expect(result.ok === false && result.errors[0]!.fixes).toBeUndefined();
    });

    it("reports a forbidden character before suggesting an id fix", () => {
      expect(code(`[#${ch(0x200e)}]`)).toBe("bad-reference-character");
    });

    it("offers no id fix that would be too long", () => {
      const result = parseFormula(`[#${"a".repeat(LIMITS.referenceUnits - 3)}]`);
      expect(result).toMatchObject({ ok: false, errors: [{ code: "bad-id-reference" }] });
      expect(result.ok === false && result.errors[0]!.fixes).toBeUndefined();
    });

    it("reports limit errors across the whole input, and a stray # by code point", () => {
      const spaces = parseFormula(`1${" ".repeat(LIMITS.sourceUnits)}`);
      expect(spaces).toMatchObject({ ok: false, errors: [{ code: "source-too-long", span: { start: 0, end: LIMITS.sourceUnits + 1 } }] });
      expect(parseFormula("#")).toMatchObject({ ok: false, errors: [{ params: { codePoint: 35 } }] });
    });

    it("returns a diagnostic rather than throwing when the stack is too small for a valid formula", () => {
      const parser = fileURLToPath(new URL("./parser.ts", import.meta.url));
      const script = `
        import { parseFormula } from ${JSON.stringify(parser)};
        const n = ${LIMITS.nesting};
        const result = parseFormula("F(".repeat(n) + "1" + ")".repeat(n));
        console.log(JSON.stringify({ ok: result.ok, code: result.ok ? null : result.errors[0].code }));
      `;
      const out = execFileSync(process.execPath, ["--stack-size=120", "--input-type=module", "-e", script], { encoding: "utf8" });
      expect(JSON.parse(out)).toEqual({ ok: false, code: "nesting-too-deep" });
    }, 30_000);

    it("rethrows nothing: every failure is a result", () => {
      for (const source of ["(", ")", "[", "]", '"', "#", "=", "^", "f(", "f(;", "1e", "[#"]) {
        expect(() => parseFormula(source)).not.toThrow();
        expect(parseFormula(source).ok).toBe(false);
      }
    });
  });

  describe("edge cases", () => {
    it("treats the empty string as no formula", () => {
      expect(parseFormula("")).toEqual({ ok: true, tree: null, warnings: [] });
      expect(print(null)).toBe("");
      expect(references(null)).toEqual([]);
      expect(sexpr(null)).toBe("_");
      expect(withoutParens(null)).toBeNull();
    });

    it("doesn't warn about commas unless every argument is a bare number", () => {
      for (const source of ["IF(a(),1,5)", "SUM(1;5)", "SUM(1)", "SUM(1,)", "SUM(-1,5)"]) {
        const result = parseFormula(source);
        expect(result.ok && result.warnings, source).toEqual([]);
      }
    });

    it("keeps separators inside strings and references out of the separator check", () => {
      expect(parsed('f(";",",")')).toBe('(F ";" ",")');
      expect(parsed("f([a;b],[c,d])")).toBe('(F @"a;b" @"c,d")');
    });

    it("checks mixed separators per call, so nested calls are independent", () => {
      expect(parseFormula("f(g(1,2);h(3;4))").ok).toBe(true);
      expect(code("f(g(1,2;3);4)")).toBe("mixed-separators");
    });

    it("classifies TRUE only as a complete name", () => {
      expect(code("TRUEX")).toBe("bare-identifier");
      expect(code("TRUE.X")).toBe("bare-identifier");
      expect(parsed("TRUE.X(1)")).toBe("(TRUE.X 1)");
    });

    it("keeps Unicode, whitespace and brackets inside references exactly", () => {
      expect(parsed("[  价格 ]")).toBe('@"  价格 "');
      expect(parsed("[a  b]")).toBe('@"a  b"');
      expect(parsed(`[Client${ch(0x2019)}s name]`)).toBe(`@"Client${ch(0x2019)}s name"`);
      expect(parsed(`[a${ch(0xa0)}b]`)).toBe(`@"a${ch(0xa0)}b"`);
      expect(parsed(`[👩${ch(0x200d)}💻]`)).toBe(`@"👩${ch(0x200d)}💻"`);
    });

    it("keeps curly quotes and other text inside strings", () => {
      expect(parsed(`"${ch(0x201c)}x${ch(0xa0)}y"`)).toBe(JSON.stringify(`${ch(0x201c)}x${ch(0xa0)}y`));
    });

    it("accepts number extremes that stay finite and an all-zero literal", () => {
      expect(parseFormula("1.7976931348623157e308").ok).toBe(true);
      expect(parseFormula("5e-324").ok).toBe(true);
      expect(parseFormula("0e999").ok).toBe(true);
      expect(parseFormula("0.000e-999").ok).toBe(true);
    });

    it("accepts the limits exactly and rejects one more", () => {
      const nested = (n: number) => `${"(".repeat(n)}1${")".repeat(n)}`;
      expect(parseFormula(nested(LIMITS.nesting)).ok).toBe(true);
      expect(code(nested(LIMITS.nesting + 1))).toBe("nesting-too-deep");

      const calls = (n: number) => `${"f(".repeat(n)}${")".repeat(n)}`;
      expect(parseFormula(calls(LIMITS.nesting)).ok).toBe(true);
      expect(code(calls(LIMITS.nesting + 1))).toBe("nesting-too-deep");

      expect(parseFormula(`${"-".repeat(LIMITS.prefixRun)}1`).ok).toBe(true);
      expect(code(`${"-".repeat(LIMITS.prefixRun + 1)}1`)).toBe("prefix-run-too-long");
      expect(parseFormula(`1${"%".repeat(LIMITS.percentRun)}`).ok).toBe(true);
      expect(code(`1${"%".repeat(LIMITS.percentRun + 1)}`)).toBe("percent-run-too-long");

      const args = (n: number) => `f(${Array(n).fill("1").join(";")})`;
      expect(parseFormula(args(LIMITS.arguments)).ok).toBe(true);
      expect(code(args(LIMITS.arguments + 1))).toBe("too-many-arguments");

      const refs = (n: number) => Array(n).fill("[a]").join("+");
      expect(parseFormula(refs(LIMITS.references)).ok).toBe(true);
      expect(code(refs(LIMITS.references + 1))).toBe("too-many-references");

      const sum = (terms: number) => Array(terms).fill("1").join("+"); // 2n-1 tokens
      expect(parseFormula(sum(2_048)).ok).toBe(true);
      expect(code(`${sum(2_048)}+1`)).toBe("too-many-tokens");
      expect(parseFormula(`=${sum(2_048)}`).ok).toBe(true);

      expect(parseFormula(`"${"x".repeat(LIMITS.sourceUnits - 2)}"`).ok).toBe(true);
      expect(code(`"${"x".repeat(LIMITS.sourceUnits - 1)}"`)).toBe("source-too-long");
      expect(code("1".repeat(LIMITS.rawUnits + 1))).toBe("source-too-long");

      const refBody = (n: number) => `[${"a".repeat(n)}]`;
      expect(parseFormula(refBody(LIMITS.referenceUnits - 2)).ok).toBe(true);
      expect(code(refBody(LIMITS.referenceUnits - 1))).toBe("reference-too-long");
    });

    it("counts each reference as one unit, so a rename can't push a formula over the limit", () => {
      const name = `[${"n".repeat(256)}]`;
      const source = Array(LIMITS.references).fill(name).join("+");
      expect(source.length).toBeGreaterThan(LIMITS.sourceUnits);
      expect(parseFormula(source).ok).toBe(true);
    });

    it("accepts the largest display form and a just-over raw length", () => {
      const name = `[${"]]".repeat(256)}]`;
      const refs = `${Array(255).fill(name).join("+")}+${name}`;
      const padding = " ".repeat(LIMITS.sourceUnits - (refs.length - 256 * (name.length - 1)));
      const source = refs + padding;
      expect(source.length).toBe(16_384 + 256 * 513);
      expect(parseFormula(source).ok).toBe(true);
      expect(code(`${source} `)).toBe("source-too-long");
    });

    it("caps diagnostics", () => {
      const result = parseFormula("@".repeat(1_000));
      expect(result.ok === false && result.errors.length).toBe(LIMITS.diagnostics);
    });

    it("reports a limit before lexical noise", () => {
      const result = parseFormula(`${Array(300).fill("[a]").join("+")}+@`);
      expect(result.ok === false && result.errors[0]!.code).toBe("too-many-references");
    });

    it("gives the same result when parsing twice, with no state left behind", () => {
      for (const source of ["1+2", "(", "[a", "1=2=3"]) expect(parseFormula(source)).toEqual(parseFormula(source));
    });

    it("doesn't treat prototype names specially", () => {
      expect(parsed("constructor(1)")).toBe("(CONSTRUCTOR 1)");
      expect(parsed("__proto__(1)".replace("__proto__", "proto__"))).toBe("(PROTO__ 1)");
      expect(parsed("[__proto__]")).toBe('@"__proto__"');
    });
  });
});

describe("operator precedence table", () => {
  const LEVEL: Record<string, number> = { "=": 1, "<>": 1, "<": 1, "<=": 1, ">": 1, ">=": 1, "&": 2, "+": 3, "-": 3, "*": 4, "/": 4, "^": 5 };
  const OPS = Object.keys(LEVEL);
  const pairs = OPS.flatMap((a) => OPS.map((b) => [a, b] as const));
  const allowed = pairs.filter(([a, b]) => !(LEVEL[a] === 1 && LEVEL[b] === 1) && !(a === "^" && b === "^"));

  describe("positive", () => {
    it.each(allowed)("groups a %s b %s c as written in the table", (a, b) => {
      const expected = LEVEL[a]! >= LEVEL[b]! ? `(1${a}2)${b}3` : `1${a}(2${b}3)`;
      expect(noSpans(withoutParens(tree(`1${a}2${b}3`)))).toEqual(noSpans(withoutParens(tree(expected))));
    });
  });

  describe("negative", () => {
    it.each(pairs.filter(([a, b]) => LEVEL[a] === 1 && LEVEL[b] === 1))("rejects a %s b %s c", (a, b) => {
      expect(code(`1${a}2${b}3`)).toBe("chained-comparison");
    });
  });

  describe("edge cases", () => {
    it("covers all 144 ordered pairs", () => {
      expect(pairs).toHaveLength(144);
      expect(allowed).toHaveLength(144 - 36 - 1);
    });

    it("binds prefix above percent and percent above power", () => {
      expect(parsed("-5%")).toBe("(% (neg 5))");
      expect(parsed("2^5%")).toBe("(^ 2 (% 5))");
    });
  });
});

/** Builds trees without using the parser, following the grammar's levels. */
function generator(seed: number) {
  const r = rng(seed);
  const span = { start: 0, end: 0 };
  const NUMBERS = ["0", "1", "42", "0.5", ".5", "1e5", "2E-3", "1.5e+2"];
  const STRINGS = ["", "a", 'q"q', "😀", "a;b", "[x]", "=1"];
  const NAMES = ["a", "Unit price", "#x", "##y", "]", "[", "a]b[c", "😀", ".A1", "$", " s ", "x;y", "p_aaaaaaaaaaaaaaaaaaaaaaaaa"];
  const ERRORS = ["#N/A", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!"] as const;
  const pick = <T,>(items: readonly T[]) => items[r(items.length)]!;
  const seen = new Set<string>();

  const primary = (depth: number): Node => {
    const choice = r(depth <= 0 ? 5 : 8);
    seen.add(["number", "string", "logical", "error", "ref", "call", "call", "paren"][choice]!);
    if (choice === 0) {
      const raw = pick(NUMBERS);
      return { k: "number", value: Number(raw), raw, span };
    }
    if (choice === 1) return { k: "string", value: pick(STRINGS), span };
    if (choice === 2) return { k: "logical", value: r(2) === 0, span };
    if (choice === 3) return { k: "error", code: pick(ERRORS), span };
    if (choice === 4) return r(2) === 0 ? { k: "ref", by: "id", key: ID, span } : { k: "ref", by: "name", key: pick(NAMES), span };
    if (choice === 7) return { k: "paren", arg: comparison(depth - 1), span };
    const count = 1 + r(4);
    const args = Array.from({ length: count }, () => (r(4) === 0 ? null : comparison(depth - 1)));
    return { k: "call", name: pick(["SUM", "IF", "DB.HAS", "F_1"]), args: count === 1 && args[0] === null ? [] : args, span };
  };
  const prefix = (depth: number, allowPrefix: boolean): Node => {
    let node = primary(depth);
    if (allowPrefix) {
      for (let i = r(3); i > 0; i--) {
        seen.add("unary");
        node = { k: "unary", op: r(2) === 0 ? "-" : "+", arg: node, span };
      }
    }
    return node;
  };
  const postfix = (depth: number, allowPrefix: boolean): Node => {
    let node = prefix(depth, allowPrefix);
    for (let i = r(4) === 0 ? 1 + r(2) : 0; i > 0; i--) {
      seen.add("percent");
      node = { k: "percent", arg: node, span };
    }
    return node;
  };
  const power = (depth: number): Node => {
    if (r(5) !== 0) return postfix(depth, true);
    seen.add("binary");
    return { k: "binary", op: "^", left: postfix(depth, false), right: postfix(depth, true), span };
  };
  const chain = (next: (depth: number) => Node, ops: readonly ("+" | "-" | "*" | "/" | "&")[], depth: number): Node => {
    let node = next(depth);
    for (let i = r(3) === 0 ? 1 + r(3) : 0; i > 0; i--) node = { k: "binary", op: pick(ops), left: node, right: next(depth), span };
    return node;
  };
  const multiply = (depth: number) => chain(power, ["*", "/"], depth);
  const additive = (depth: number) => chain(multiply, ["+", "-"], depth);
  const concat = (depth: number) => chain(additive, ["&"], depth);
  function comparison(depth: number): Node {
    const left = concat(depth);
    if (r(5) !== 0) return left;
    return { k: "binary", op: pick(["=", "<>", "<", "<=", ">", ">="] as const), left, right: concat(depth), span };
  }
  return { comparison, seen };
}

describe("property tests", () => {
  describe("positive", () => {
    it("reads back 5,000 independently generated trees exactly", async () => {
      const { comparison, seen } = generator(7);
      let checked = 0;
      for (let i = 0; i < 5_000; i++) {
        if (i % 50 === 0) await new Promise((resolve) => setImmediate(resolve)); // keep CI's test worker responsive
        const made = comparison(i % 10 === 0 ? 2 : 1); // mostly small trees: depth 2 averages thousands of characters
        const text = print(made);
        if (text.length > 4_000) continue; // can't exceed the token limit below this
        checked++;
        const result = parseFormula(text);
        if (!result.ok) throw new Error(`${text}: ${result.errors[0]!.code}`);
        // Compared as text: a deep equality check on 5,000 large trees took 37 s under CI's coverage.
        if (sexpr(result.tree) !== sexpr(made)) expect(sexpr(result.tree)).toBe(sexpr(made));
      }
      expect(checked).toBeGreaterThan(4_000);
      for (const kind of ["number", "string", "logical", "error", "ref", "call", "paren", "unary", "percent", "binary"]) expect(seen, kind).toContain(kind);
    });
  });

  describe("negative", () => {
    it("never throws on 40,000 token soups, and both accepts and rejects some", () => {
      const r = rng(11);
      const pieces = ["1", ".5", "1e", '"', '"a"', "[a]", "[", "]", "#N/A", "#", "(", ")", "f(", ";", ",", "+", "-", "*", "/", "^", "%", "&", "=", "<", ">", "TRUE", "x", " ", "\n", "😀", ch(0xd800), ch(0)];
      let accepted = 0;
      const kinds = new Set<string>();
      for (let i = 0; i < 40_000; i++) {
        const text = Array.from({ length: 1 + r(8) }, () => pieces[r(pieces.length)]).join("");
        const result = parseFormula(text);
        if (result.ok) {
          accepted++;
          kinds.add(result.tree?.k ?? "none");
          expect(noSpans(parseFormula(print(result.tree)).ok)).toBe(true);
        }
      }
      expect(accepted).toBeGreaterThan(1_000);
      expect(accepted).toBeLessThan(30_000);
      for (const kind of ["number", "string", "logical", "error", "ref", "call", "unary", "percent", "binary", "paren"]) expect(kinds, kind).toContain(kind);
    });
  });

  describe("edge cases", () => {
    const isLinear = (steps: (size: number) => number) => {
      const [a, b, c] = [steps(1_000), steps(2_000), steps(4_000)];
      return b / a < 2.5 && c / b < 2.5;
    };

    it.each([
      ["brackets", (n: number) => "[".repeat(n)],
      ["escaped brackets", (n: number) => `[${"]]".repeat(n / 2)}`],
      ["quotes", (n: number) => '"'.repeat(n)],
      ["open string", (n: number) => `"${"a".repeat(n)}`],
      ["digits", (n: number) => "1".repeat(n)],
      ["bad exponents", (n: number) => "1e".repeat(n / 2)],
      ["hashes", (n: number) => "#".repeat(n)],
      ["sum", (n: number) => "1+".repeat(n / 2)],
      ["dots", (n: number) => "a.".repeat(n / 2)],
      ["invalid characters", (n: number) => "@".repeat(n)],
    ])("scans %s in linear steps", (_label, make) => {
      expect(isLinear((size) => parseWithStats(make(size)).steps)).toBe(true);
    });

    it("the linearity check can fail: it rejects a quadratic step count", () => {
      expect(isLinear((size) => size * size)).toBe(false);
    });

    const inSmallStack = (stackKb: number, body: string) => {
      const parser = fileURLToPath(new URL("./parser.ts", import.meta.url));
      const printer = fileURLToPath(new URL("./print.ts", import.meta.url));
      const script = `
        import { parseFormula } from ${JSON.stringify(parser)};
        import { print, references } from ${JSON.stringify(printer)};
        const check = (source) => {
          const result = parseFormula(source);
          if (!result.ok) throw new Error(result.errors[0].code);
          if (print(result.tree) !== source) throw new Error("print changed the text");
          references(result.tree);
          return result.tree;
        };
        ${body}
      `;
      return JSON.parse(execFileSync(process.execPath, [`--stack-size=${stackKb}`, "--input-type=module", "-e", script], { encoding: "utf8" })) as unknown;
    };

    it("handles the longest chain in a stack where a naive recursive walker overflows", () => {
      const out = inSmallStack(
        150,
        `const tree = check(Array(2048).fill("1").join("+"));
         const naive = (n) => (n.k === "binary" ? naive(n.left) + naive(n.right) : 1);
         let overflowed = false;
         try { naive(tree); } catch (e) { overflowed = e instanceof RangeError; }
         console.log(JSON.stringify({ overflowed }));`,
      );
      expect(out).toEqual({ overflowed: true });
    }, 30_000);

    it("handles the deepest valid nesting well inside Node's default stack", () => {
      const out = inSmallStack(
        800,
        `check("(".repeat(128) + "-".repeat(8) + "1" + "%".repeat(8) + ")".repeat(128));
         check("F(".repeat(127) + "(" + "1" + ")" + ")".repeat(127));
         console.log(JSON.stringify({ done: true }));`,
      );
      expect(out).toEqual({ done: true });
    }, 30_000);
  });
});
