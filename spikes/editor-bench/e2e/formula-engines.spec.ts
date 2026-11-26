import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { chromium, expect, firefox, test, webkit, type BrowserType } from "@playwright/test";

/**
 * Formula number rules must give identical bits on V8, JavaScriptCore and SpiderMonkey (semantics design).
 * Each engine runs the real source. Locally a browser that isn't installed is skipped; CI requires all three.
 */

const root = new URL("../../../packages/formula/", import.meta.url);
const typed = readFileSync(new URL("src/eval/number.ts", root), "utf8");
const strip = (text: string) => stripTypeScriptTypes(text).replace(/^import [^;]*;$/gm, "").replace(/^export /gm, "");
const typedMath = readFileSync(new URL("src/eval/math.ts", root), "utf8");
const mathSource = strip(typedMath);
/** number.ts counts work in work.ts, so the two load together. */
const workSource = strip(readFileSync(new URL("src/eval/work.ts", root), "utf8"));
const source = `${workSource}\n${strip(typed)}`;
const vectors = JSON.parse(readFileSync(new URL("fixtures/number-vectors.json", root), "utf8")) as unknown;
const mathVectors = JSON.parse(readFileSync(new URL("fixtures/math-vectors.json", root), "utf8")) as unknown;

/** Runs in the page. Returns vector failures and a hash of every result's bits over a seeded sweep. */
const program = (code: string, vectorsJson: string, count: number, mathCode: string) => `(() => {
  ${code}
  const math = (() => { ${mathCode}; return { exp, ln, log10, powWhole, powReal }; })();
  const m = ${JSON.stringify(mathVectors)};
  const v = ${vectorsJson};
  let failures = 0;
  for (const [x, want] of v.canon) if (canon(x) !== want) failures++;
  for (const [x, want] of v.snap) if (snap(x) !== want) failures++;
  for (const [a, b, want] of v.add) if (add(a, b) !== want) failures++;
  for (const [a, b, want] of v.subtract) if (subtract(a, b) !== want) failures++;
  for (const [x, want] of m.exp) if (!Object.is(math.exp(x), want)) failures++;
  for (const [x, want] of m.ln) if (!Object.is(math.ln(x), want)) failures++;
  for (const [x, want] of m.log10) if (!Object.is(math.log10(x), want)) failures++;
  for (const [x, n, want] of m.whole) if (!Object.is(math.powWhole(x, n), want)) failures++;
  for (const [x, y, want] of m.real) if (!Object.is(math.powReal(x, y), want)) failures++;
  const view = new DataView(new ArrayBuffer(8));
  let state = 20261123, hash = 2166136261;
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; };
  const sample = () => {
    const kind = next() % 4;
    if (kind === 0) return (next() % 100000000) / 10 ** (next() % 8) * (next() % 2 ? 1 : -1);
    if (kind === 1) return (next() % 1000) / 10 * (1 + ((next() % 17) - 8) * Number.EPSILON);
    view.setUint32(0, ((next() & 0x800fffff) | ((kind === 2 ? 0 : (next() % 2046) + 1) << 20)) >>> 0);
    view.setUint32(4, next());
    return view.getFloat64(0);
  };
  const mix = (x) => { view.setFloat64(0, x); hash = Math.imul(hash ^ view.getUint32(0), 16777619); hash = Math.imul(hash ^ view.getUint32(4), 16777619); };
  for (let i = 0; i < ${count}; i++) { const a = sample(), b = sample(); mix(canon(a)); mix(snap(a)); mix(add(a, b)); mix(subtract(a, b));
    if (i % 8 === 0) { const p = Math.abs(a) || 1, q = (next() % 2000 - 1000) / 7; mix(math.ln(p)); mix(math.log10(p)); mix(math.exp(q)); mix(math.powReal((next() % 100000 + 1) / 100, q)); mix(math.powWhole((next() % 100000 + 1) / 100 * (next() % 2 ? 1 : -1), next() % 200 - 100)); } }
  return { failures, hash: hash >>> 0 };
})()`;

const unicodeTable = readFileSync(new URL("src/eval/unicode-v1.json", root), "utf8");
const textVectors = readFileSync(new URL("fixtures/text-vectors.json", root), "utf8");
const compareVectors = readFileSync(new URL("fixtures/compare-vectors.json", root), "utf8");
const errorCodes = /export const ERROR_CODES = (\[[^\]]*\])/.exec(readFileSync(new URL("src/tree.ts", root), "utf8"))![1];
const dateVectors = readFileSync(new URL("fixtures/date-logic-vectors.json", root), "utf8");
const unicodeCases = readFileSync(new URL("fixtures/unicode-nfc-conformance.json", root), "utf8");
const moduleSource = ["work", "calendar", "number", "math", "value", "convert", "operators", "functions-math", "unicode", "functions-text", "zone", "functions-date", "functions-logic", "compare", "filter", "aggregates"]
  .map((name) => strip(readFileSync(new URL(`src/eval/${name}.ts`, root), "utf8")).replace(/^import [^;]*;$/gm, ""))
  .join("\n");
const operatorVectors = readFileSync(new URL("fixtures/operator-vectors.json", root), "utf8");

/**
 * The whole evaluator as real ES modules, served from a routed origin: each file has its types stripped, `.ts`
 * imports pointed at `.js`, JSON imports inlined (import attributes aren't in every engine yet) and the two schema
 * values it needs served as their own module.
 */
const sourceRoot = new URL("src/", root);
const schemaRoot = new URL("../schema/src/", root);
const maxSourceUnits = /export const MAX_FORMULA_SOURCE_UNITS = ([0-9_]+);/.exec(readFileSync(new URL("index.ts", schemaRoot), "utf8"))![1];
const schemaModule = `${stripTypeScriptTypes(readFileSync(new URL("names.ts", schemaRoot), "utf8"))}\nexport const MAX_FORMULA_SOURCE_UNITS = ${maxSourceUnits};`;
const JSON_IMPORT = /^import (\w+) from "(\.\/[^"]+\.json)" with \{ type: "json" \};$/gm;

function servedModule(path: string, edit: (text: string) => string = (text) => text): string {
  const file = new URL(path, sourceRoot);
  return stripTypeScriptTypes(edit(readFileSync(file, "utf8")))
    .replace(JSON_IMPORT, (_, name: string, json: string) => `const ${name} = ${readFileSync(new URL(json, file), "utf8")};`)
    .replace(/from "@workspace\/schema"/g, 'from "/schema.js"')
    .replace(/from "(\.\.?\/[^"]+)\.ts"/g, 'from "$1.js"');
}

const corpusJson = readFileSync(new URL("fixtures/corpus-expected.json", root), "utf8");
const workload = JSON.parse(readFileSync(new URL("fixtures/evaluator-workload.json", root), "utf8")) as { hash: number; passes: number; cells: number };
type EvaluatorRun = { problems: string[]; hash: number; passes: number; cells: number; engine: string };

/** Runs the corpus and the pinned workload in one engine. `edits` changes a source file before it is served. */
async function runEvaluator(type: BrowserType, edits: Record<string, (text: string) => string> = {}): Promise<EvaluatorRun> {
  const browser = await type.launch();
  try {
    const page = await browser.newPage();
    await page.route("http://formula.test/**", (route) => {
      const path = new URL(route.request().url()).pathname.slice(1);
      if (path === "") return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>formula</title>" });
      if (path === "schema.js") return route.fulfill({ contentType: "text/javascript", body: schemaModule });
      const typed = path.replace(/\.js$/, ".ts");
      return route.fulfill({ contentType: "text/javascript", body: servedModule(typed, edits[typed]) });
    });
    await page.goto("http://formula.test/");
    const result = (await page.evaluate(`(async () => {
      const { evaluatorWorkload, runCorpusFormula } = await import("/evaluator-testing.js");
      const { checkCorpus } = await import("/testing.js");
      const problems = checkCorpus(${corpusJson}, [], (text, context) => runCorpusFormula(context, text));
      return { problems, ...evaluatorWorkload() };
    })()`)) as Omit<EvaluatorRun, "engine">;
    return { ...result, engine: type.name() };
  } finally {
    await browser.close();
  }
}

/** Runs every operator, function and conversion vector, returning failures and a hash of all outputs. */
const operatorProgram = (code: string) => `(() => {
  const UNICODE_TABLE = ${unicodeTable};
  const ERROR_CODES = ${errorCodes};
  ${code}
  const v = ${operatorVectors};
  const textCases = ${textVectors};
  const nfcCases = ${unicodeCases};
  const dateCases = ${dateVectors};
  const compareCases = ${compareVectors};
  const context = { promote: (days) => days * 86400000 + 18000000, offsetSeconds: () => -18000, chargeText: (n) => { fuelUnits += Math.max(1, Math.ceil(n / 16)); }, chargeSearch: (n) => { fuelUnits += n; }, chargeComplex: (blocks) => { fuelUnits += blocks; }, charge: (kind, n) => { fuelUnits += n; } };
  let fuelUnits = 0;
  let failures = 0, hash = 2166136261, checks = 0;
  const check = (got, want) => {
    checks++;
    const text = JSON.stringify(got);
    if (text !== JSON.stringify(want) || Object.is(got, -0)) failures++;
    for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  };
  for (const [op, a, b, want] of v.operators) check(arithmetic(op, a, b, context), want);
  for (const [kind, x, want] of v.unary) check(kind === "neg" ? negate(x) : percent(x), want);
  for (const [name, args, want] of v.functions) check(MATH_FUNCTIONS.get(name)(args), want);
  for (const [kind, x, want] of v.conversions) check(kind === "number" ? toNumber(x) : kind === "logical" ? toLogical(x) : toText(x, context), want);
  for (const [name, args, want] of textCases.functions) check(TEXT_FUNCTIONS.get(name)(args, context), want);
  for (const [a, b, want] of textCases.concat) check(concatenate([a, b], context), want);
  for (const [source, want] of nfcCases.cases) check(nfc(source, () => {}), want);
  const zoneContexts = Object.fromEntries(Object.entries(dateCases.zones).map(([key, zone]) => [key, createZoneContext(zone, dateCases.nowUtcMs)]));
  for (const [zone, name, args, want] of dateCases.dates) check(DATE_FUNCTIONS.get(name)(args, zoneContexts[zone]), want);
  for (const [name, args, want] of dateCases.eager) check(LOGIC_FUNCTIONS.get(name)(args), want);
  for (const [name, args, want] of dateCases.lazy) check(LAZY_FUNCTIONS.get(name)(args.map((arg) => () => arg)), want);
  const compareZones = Object.fromEntries(Object.entries(compareCases.zones).map(([key, zone]) => [key, createZoneContext(zone, 0)]));
  const asRows = (pairs) => pairs.map(([rowId, value]) => ({ rowId, value }));
  const asArgs = (pairs) => pairs.map(([value, referenceLike]) => ({ value, referenceLike }));
  for (const [zone, op, a, b, want] of compareCases.compare) check(compareValues(op, a, b, compareZones[zone]), want);
  for (const [zone, pairs, descending, want] of compareCases.sort) check(sortRows(asRows(pairs), descending, compareZones[zone]), want);
  for (const [zone, pairs, descending, want] of compareCases.group) check(groupRows(asRows(pairs), descending, compareZones[zone]).map((g) => [g.label, g.rowIds]), want);
  for (const [zone, type, op, raw, cell, want] of compareCases.filter) check(filterMatches(type, op, raw, cell, compareZones[zone]), want);
  for (const [name, pairs, want] of compareCases.aggregate) check(AGGREGATE_FUNCTIONS.get(name)(asArgs(pairs), compareZones.UTC), want);
  for (const [kind, values, dated, want] of compareCases.rollup) check(rollup(kind, values, dated, compareZones.UTC), want);
  for (const [list, x, want] of compareCases.has) check(has(list, x, compareZones.UTC), want);
  const cap = "a".repeat(32767);
  check(concatenate([cap, "b"], context), { t: "error", code: "#VALUE!" });
  check(concatenate(["a".repeat(32765) + "\\u1e79", "\\u032d"], context), { t: "error", code: "#VALUE!" });
  check(TEXT_FUNCTIONS.get("REPT")(["\\u{16d67}", 65535], context), { t: "error", code: "#VALUE!" });
  check(TEXT_FUNCTIONS.get("UPPER")([cap], context), "A".repeat(32767));
  const count = checks;
  const mixText = (text) => { for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619); };
  mixText(String(fuelUnits));
  for (const zone of Object.values(zoneContexts)) {
    for (let days = -719162; days <= 2932896; days += 997) {
      const date = { t: "date", days };
      const instant = { t: "datetime", ms: zone.promote(days) + 45296789 };
      for (const name of ["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND", "WEEKDAY", "ISOWEEKNUM", "DB.DATEONLY"]) {
        mixText(JSON.stringify(DATE_FUNCTIONS.get(name)([date], zone)));
        mixText(JSON.stringify(DATE_FUNCTIONS.get(name)([instant], zone)));
      }
      const civil = civilFromDays(days);
      mixText(JSON.stringify(DATE_FUNCTIONS.get("DATE")([civil.year, civil.month + 13, civil.day - 40], zone)));
      mixText(JSON.stringify(DATE_FUNCTIONS.get("DB.DATETIME")([civil.year, civil.month, civil.day, 2, 30, 15], zone)));
      mixText(JSON.stringify(DATE_FUNCTIONS.get("DATEVALUE")([formatDay(days) + "T23:30:15.5+05:45"], zone)));
      mixText(JSON.stringify(DATE_FUNCTIONS.get("DAYS")([instant, date], zone)));
      mixText(JSON.stringify(DATE_FUNCTIONS.get("EDATE")([date, 1], zone)));
      mixText(JSON.stringify(compareValues("<", date, instant, zone)));
      mixText(JSON.stringify(sortRows([{ rowId: "b", value: instant }, { rowId: "a", value: date }, { rowId: "c", value: civil.year % 2 ? "x" + civil.day : civil.month }], days % 2 === 0, zone)));
      mixText(JSON.stringify(DATE_FUNCTIONS.get("EOMONTH")([date, -1], zone)));
    }
  }
  for (let cp = 0; cp <= 0x1ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const text = String.fromCodePoint(cp);
    for (const name of ["UPPER", "LOWER", "PROPER"]) mixText(TEXT_FUNCTIONS.get(name)([text], context));
    mixText(nfc(text, () => {}));
    mixText(foldKey(text, () => {}));
  }
  const view = new DataView(new ArrayBuffer(8));
  let state = 20261125;
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return (t ^ (t >>> 14)) >>> 0; };
  const sample = () => {
    const kind = next() % 4;
    const sign = next() % 2 ? 1 : -1;
    if (kind === 0) return sign * (next() % 100000000) / 10 ** (next() % 8);
    if (kind === 1) return sign * (next() % 1000) / 10 * (1 + ((next() % 17) - 8) * Number.EPSILON);
    if (kind === 2) return sign * (next() % 100000 + 1) * 10 ** -(next() % 25);
    view.setUint32(0, ((next() & 0x800fffff) | ((next() % 2047) << 20)) >>> 0);
    view.setUint32(4, next());
    return view.getFloat64(0);
  };
  const mix = (value) => { const text = JSON.stringify(value); for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619); };
  for (let i = 0; i < 20000; i++) {
    const a = sample(), b = sample(), d = next() % 21 - 10;
    mix(MATH_FUNCTIONS.get("MOD")([a, b]));
    mix(MATH_FUNCTIONS.get("CEILING")([a, b]));
    mix(MATH_FUNCTIONS.get("FLOOR")([a, b]));
    for (const name of ["ROUND", "ROUNDUP", "ROUNDDOWN", "TRUNC"]) mix(MATH_FUNCTIONS.get(name)([a, d]));
  }
  return { failures, hash: hash >>> 0, count };
})()`;

const parsedOperators = JSON.parse(operatorVectors) as Record<string, unknown[]>;
const parsedText = JSON.parse(textVectors) as Record<string, unknown[]>;
const parsedCases = JSON.parse(unicodeCases) as { cases: unknown[] };
const parsedDates = JSON.parse(dateVectors) as Record<string, unknown[]>;
const parsedCompare = JSON.parse(compareVectors) as Record<string, unknown[]>;
const expectedChecks = ["operators", "unary", "functions", "conversions"].reduce((sum, key) => sum + parsedOperators[key]!.length, 0) + parsedText.functions!.length + parsedText.concat!.length + parsedCases.cases.length + parsedDates.dates!.length + parsedDates.eager!.length + parsedDates.lazy!.length + ["compare", "sort", "group", "filter", "aggregate", "rollup", "has"].reduce((sum, key) => sum + parsedCompare[key]!.length, 0) + 4;

async function runOperators(type: BrowserType, code: string = moduleSource) {
  const browser = await type.launch();
  try {
    const page = await browser.newPage();
    const result = (await page.evaluate(operatorProgram(code))) as { failures: number; hash: number; count: number };
    return { ...result, engine: type.name() };
  } finally {
    await browser.close();
  }
}

const engines: [string, BrowserType][] = [["chromium", chromium], ["webkit", webkit], ["firefox", firefox]];
const inCi = process.env.CI !== undefined && process.env.CI !== "" && process.env.CI !== "false";

async function run(type: BrowserType, count: number, code: string = source, mathCode: string = mathSource) {
  const browser = await type.launch();
  try {
    const page = await browser.newPage();
    const result = (await page.evaluate(program(code, JSON.stringify(vectors), count, mathCode))) as { failures: number; hash: number };
    return { ...result, engine: type.name() };
  } finally {
    await browser.close();
  }
}

// One browser project drives all three engines, so this file runs once.
test.describe("formula number engines", () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== "chromium"));
  const available = engines.filter(([, type]) => inCi || existsSync(type.executablePath()));

  test.describe("positive", () => {
    test("every engine passes the vectors and computes the same bits", async () => {
      test.setTimeout(120_000);
      const results = [];
      for (const [, type] of available) results.push(await run(type, 50_000));
      const launched = results.map((r) => r.engine).sort();
      if (inCi) expect(launched).toEqual(["chromium", "firefox", "webkit"]);
      else expect(launched.length).toBeGreaterThanOrEqual(1);
      for (const result of results) expect({ failures: result.failures, hash: result.hash }).toEqual({ failures: 0, hash: results[0]!.hash });
    });
  });

  test.describe("operators and functions", () => {
    test("every engine passes the vectors with identical output", async () => {
      test.setTimeout(120_000);
      const results = [];
      for (const [, type] of available) results.push(await runOperators(type));
      const launched = results.map((r) => r.engine).sort();
      if (inCi) expect(launched).toEqual(["chromium", "firefox", "webkit"]);
      else expect(launched.length).toBeGreaterThanOrEqual(1);
      for (const result of results) {
        expect(result.count).toBe(expectedChecks);
        expect({ failures: result.failures, hash: result.hash }).toEqual({ failures: 0, hash: results[0]!.hash });
      }
    });

    test("a wrong rule is caught in the page", async () => {
      const [, type] = available[0]!;
      const from = "next >= 53";
      expect(moduleSource).toContain(from);
      const good = await runOperators(type);
      const bad = await runOperators(type, moduleSource.replace(from, "next >= 54"));
      expect(bad.failures).toBeGreaterThan(0);
      expect(bad.hash).not.toBe(good.hash);
    });
  });

  test.describe("text in the page", () => {
    for (const [name, from, to] of [
      ["a broken composition", "const blocked = out.length - 1 > starter && (lastClass === 0 || lastClass >= cc);", "const blocked = false;"],
      ["the engine's own normalize", "badText() : produced(parts.join(\"\"), charge)", "badText() : parts.join(\"\").normalize(\"NFD\")"],
    ] as const) {
      test(`${name} is caught`, async () => {
        const [, type] = available[0]!;
        expect(moduleSource).toContain(from);
        const bad = await runOperators(type, moduleSource.replace(from, to));
        expect(bad.failures).toBeGreaterThan(0);
      });
    }
  });

  test.describe("negative", () => {
    test("a wrong number rule is caught by both the vectors and the hash", async () => {
      const [, type] = available[0]!;
      const from = "x.toPrecision(15)";
      expect(typed).toContain(from);
      const good = await run(type, 5_000);
      const bad = await run(type, 5_000, `${workSource}\n${strip(typed.replace(from, "x.toPrecision(14)"))}`);
      expect(bad.failures).toBeGreaterThan(0);
      expect(bad.hash).not.toBe(good.hash);
    });
  });

  test.describe("negative math", () => {
    for (const [name, from, to] of [
      ["a wrong constant", "l: 2.3190468138462996e-17", "l: 2.3190468138462996e-16"],
      ["a dropped sign", "negative ? -result : result", "result"],
    ] as const) {
      test(`${name} is caught by the vectors and the hash`, async () => {
        const [, type] = available[0]!;
        expect(typedMath).toContain(from);
        const good = await run(type, 5_000);
        const bad = await run(type, 5_000, source, strip(typedMath.replace(from, to)));
        expect(bad.failures).toBeGreaterThan(0);
        expect(bad.hash).not.toBe(good.hash);
      });
    }
  });

  test.describe("the evaluator", () => {
    test("every engine evaluates the corpus and reaches the pinned workload hash, fuel included", async () => {
      test.setTimeout(120_000);
      const results = [];
      for (const [, type] of available) results.push(await runEvaluator(type));
      const launched = results.map((r) => r.engine).sort();
      if (inCi) expect(launched).toEqual(["chromium", "firefox", "webkit"]);
      else expect(launched.length).toBeGreaterThanOrEqual(1);
      for (const result of results) expect({ engine: result.engine, problems: result.problems, hash: result.hash, passes: result.passes, cells: result.cells }).toEqual({ engine: result.engine, problems: [], hash: workload.hash, passes: workload.passes, cells: workload.cells });
    });

    test("a wrong stored-value rule is caught by the corpus and the hash", async () => {
      const [, type] = available[0]!;
      const from = "return (raw) => raw === true;";
      expect(readFileSync(new URL("eval/stored.ts", sourceRoot), "utf8")).toContain(from);
      const bad = await runEvaluator(type, { "eval/stored.ts": (text) => text.replace(from, "return (raw) => raw !== true;") });
      expect(bad.problems.length).toBeGreaterThan(0);
      expect(bad.hash).not.toBe(workload.hash);
    });

    test("a fuel change alone moves the hash, though every value stays the same", async () => {
      const [, type] = available[0]!;
      const from = "if (size > MAX_INPUT_CODE_POINTS) return badText();\n  sink.chargeText(count * text.length);\n  return produced(text.repeat(count), sink.chargeComplex);";
      expect(readFileSync(new URL("eval/functions-text.ts", sourceRoot), "utf8")).toContain(from);
      const bad = await runEvaluator(type, { "eval/functions-text.ts": (text) => text.replace(from, "if (size > MAX_INPUT_CODE_POINTS) return badText();\n  return produced(text.repeat(count), sink.chargeComplex);") });
      expect(bad.problems).toEqual([]);
      expect(bad.hash).not.toBe(workload.hash);
    });
  });

  test.describe("edge cases", () => {
    test("a sweep of zero values still checks the vectors", async () => {
      const [, type] = available[0]!;
      expect(await run(type, 0)).toMatchObject({ failures: 0, hash: 2166136261 });
    });
  });
});
