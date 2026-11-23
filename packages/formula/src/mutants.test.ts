import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Named mutants (design section 8). Each breaks one rule in a private copy of the source, and a small independent
 * oracle must notice. This proves the rules are observable, and it can be rerun after any change.
 */

type Mutant = { name: string; file: string; from: string; to: string };

const MUTANTS: Mutant[] = [
  { name: "multiplication no longer binds above addition", file: "parser.ts", from: "[\"*\", 3], [\"/\", 3]", to: "[\"*\", 2], [\"/\", 2]" },
  { name: "concatenation joins the additive level", file: "parser.ts", from: "[\"&\", 1]", to: "[\"&\", 2]" },
  { name: "chains become right-heavy", file: "parser.ts", from: "as BinaryOp, left: node, right, span", to: "as BinaryOp, left: right, right: node, span" },
  { name: "prefix operators apply in the wrong order", file: "parser.ts", from: "for (let i = ops.length - 1; i >= 0; i--) {", to: "for (let i = 0; i < ops.length; i++) {" },
  { name: "C1: comparison chains allowed", file: "parser.ts", from: "if (again?.kind === \"op\" && COMPARE.has(again.text)) stop", to: "if (false) stop" },
  { name: "C2: -x^y allowed", file: "parser.ts", from: "if (rest !== null) stop", to: "if (false) stop" },
  { name: "C3: power chains allowed", file: "parser.ts", from: "if (isOp(peek(), \"^\")) stop", to: "if (false) stop" },
  { name: "C4: mixed separators allowed", file: "parser.ts", from: "separator !== null && separator !== text", to: "false" },
  { name: "nesting limit off by one", file: "parser.ts", from: "++depth > LIMITS.nesting", to: "++depth > LIMITS.nesting + 1" },
  { name: "references count their full length", file: "parser.ts", from: "units -= token.end - token.start - 1", to: "units -= 0" },
  { name: "]] not decoded", file: "lexer.ts", from: "rest.replaceAll(\"]]\", \"]\")", to: "rest" },
  { name: "[[ not decoded", file: "lexer.ts", from: ".replaceAll(\"[[\", \"[\")", to: "" },
  { name: "## not decoded", file: "lexer.ts", from: "body.startsWith(\"##\") ? body.slice(1) : body", to: "body" },
  { name: "a leading # isn't escaped when printing", file: "lexer.ts", from: "escaped.startsWith(\"#\") ? `#${escaped}` : escaped", to: "escaped" },
  { name: "an id may be one character short", file: "lexer.ts", from: "body.length < 25", to: "body.length < 24" },
  { name: "commas stored as written", file: "forms.ts", from: "token.text === \",\" ? \";\" : undefined", to: "token.text === \",\" ? \",\" : undefined" },
  { name: "any id accepted", file: "forms.ts", from: "index.status(id) !== \"missing\" || previous.has(id)", to: "true" },
  { name: "a chip is dropped from the token stream", file: "forms.ts", from: "pieces.push({ kind: \"ref\", token });\n      tokens.push(token);", to: "pieces.push({ kind: \"ref\", token });" },
  { name: "deleted properties resolve by name", file: "forms.ts", from: "if (entry.state !== \"live\" || entry.name === null) continue;", to: "if (entry.name === null) continue;" },
  { name: "a string scan rescans from the start (quadratic)", file: "lexer.ts", from: "steps += i - start;\n    const value = parts.join(\"\");", to: "steps += i;\n    const value = parts.join(\"\");" },
  { name: "an arity check is skipped", file: "registry.ts", from: "call.args.length < info.min || call.args.length > info.max", to: "call.args.length < info.min" },
];

const ORACLE = `
import { parseFormula, parseWithStats } from "./src/parser.ts";
import { displayText, rewriteRefs, toDisplay, toStored, validateStored } from "./src/forms.ts";
import { sexpr } from "./src/testing.ts";
const a = "p_" + "a".repeat(22), b = "p_" + "b".repeat(22), d = "p_" + "d".repeat(22);
const props = [{ id: a, name: "#x]", state: "live" }, { id: b, name: "[y", state: "live" }, { id: d, name: "Old", state: "deleted" }];
const tree = (s) => { const r = parseFormula(s); return r.ok ? sexpr(r.tree) : r.errors[0].code; };
const save = (s, prev = "") => { const r = toStored([{ t: "text", text: s }], props, prev); return r.ok ? r.source : r.errors[0].code; };
const checks = [
  [tree("1+2*3"), "(+ 1 (* 2 3))"], [tree("1&2+3"), "(& 1 (+ 2 3))"], [tree("8-4-2"), "(- (- 8 4) 2)"], [tree("-+1"), "(neg (pos 1))"],
  [tree("1=2=3"), "chained-comparison"], [tree("-2^2"), "ambiguous-power"], [tree("2^3^2"), "chained-power"], [tree("f(1;2,3)"), "mixed-separators"],
  [tree("(".repeat(129) + "1" + ")".repeat(129)), "nesting-too-deep"],
  [tree(Array(256).fill("[" + "n".repeat(100) + "]").join("+")).startsWith("("), true],
  [tree("[a]]b]"), '@"a]b"'], [tree("[a[[b]"), '@"a[b"'], [tree("[##x]"), '@"#x"'],
  [tree("[#p_" + "a".repeat(21) + "]"), "bad-id-reference"],
  [displayText(toDisplay("[#" + a + "]", props), props), "[##x]]]"],
  [save("SUM(1,2)"), "SUM(1;2)"], [save("[#p_" + "z".repeat(22) + "]"), "unknown-id"], [save("[Old]"), "unresolved-name"],
  [toStored([{ t: "text", text: "1" }, { t: "ref", id: a, label: "", status: "bound" }], props, "").ok, false],
  [toStored([{ t: "text", text: "1+" }, { t: "ref", id: a, label: "", status: "bound" }], props, "").ok, true],
  [validateStored({ languageVersion: 1, source: "ABS(1;2)" }, props, "").ok, false],
  [rewriteRefs("[#" + a + "]+[#" + b + "]", new Map([[a, b], [b, a]])).source, "[#" + b + "]+[#" + a + "]"],
];
const stringSteps = (n) => parseWithStats('"a"+'.repeat(n) + "1").steps;
checks.push([stringSteps(4000) / stringSteps(2000) < 2.5, true]);
const failed = checks.filter(([got, want]) => got !== want).length;
console.log(failed);
`;

const srcDir = fileURLToPath(new URL(".", import.meta.url));
const packageDir = fileURLToPath(new URL("..", import.meta.url));
let workDir = "";

function oracleFailures(mutant?: Mutant): number {
  cpSync(srcDir, join(workDir, "src"), { recursive: true, force: true });
  if (mutant) {
    const path = join(workDir, "src", mutant.file);
    writeFileSync(path, readFileSync(path, "utf8").replace(mutant.from, mutant.to));
  }
  try {
    return Number(execFileSync(process.execPath, ["oracle.ts"], { cwd: workDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return Number.POSITIVE_INFINITY; // a mutant that crashes the oracle was noticed too
  }
}

describe("named mutants", () => {
  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "formula-mutants-"));
    symlinkSync(join(packageDir, "node_modules"), join(workDir, "node_modules"));
    writeFileSync(join(workDir, "package.json"), '{"type":"module"}');
    writeFileSync(join(workDir, "oracle.ts"), ORACLE);
  });
  afterAll(() => rmSync(workDir, { recursive: true, force: true }));

  describe("positive", () => {
    it("the oracle passes on the real code", () => {
      expect(oracleFailures()).toBe(0);
    }, 30_000);
  });

  describe("negative", () => {
    it.each(MUTANTS.map((m) => [m.name, m] as const))("catches: %s", (_name, mutant) => {
      expect(oracleFailures(mutant)).toBeGreaterThan(0);
    }, 30_000);
  });

  describe("edge cases", () => {
    it.each(MUTANTS.map((m) => [m.name, m] as const))("the mutation still applies to the source: %s", (_name, mutant) => {
      expect(readFileSync(join(srcDir, mutant.file), "utf8").split(mutant.from)).toHaveLength(2);
    });

    it("has unique mutant names", () => {
      expect(new Set(MUTANTS.map((m) => m.name)).size).toBe(MUTANTS.length);
    });
  });
});
