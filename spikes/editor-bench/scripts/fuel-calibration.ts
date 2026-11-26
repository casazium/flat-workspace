import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { cpus, platform, release } from "node:os";
import { chromium, firefox, webkit, type BrowserType } from "@playwright/test";

/**
 * Fuel calibration in the browsers (design: evaluator plan, PR 9). Serves the formula sources as ES modules, cross-origin
 * isolated so timers keep full precision, and runs the shared calibration in each engine.
 * Usage: node scripts/fuel-calibration.ts <out-dir> [engine ...], engines from chromium, chromium-4x, webkit, firefox.
 */

const root = new URL("../../../packages/formula/", import.meta.url);
const sourceRoot = new URL("src/", root);
const schemaRoot = new URL("../schema/src/", root);
const maxSourceUnits = /export const MAX_FORMULA_SOURCE_UNITS = ([0-9_]+);/.exec(readFileSync(new URL("index.ts", schemaRoot), "utf8"))![1];
const schemaModule = `${stripTypeScriptTypes(readFileSync(new URL("names.ts", schemaRoot), "utf8"))}\nexport const MAX_FORMULA_SOURCE_UNITS = ${maxSourceUnits};`;
const JSON_IMPORT = /^import (\w+) from "(\.\/[^"]+\.json)" with \{ type: "json" \};$/gm;
const isolation = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };

function servedModule(path: string): string {
  const file = new URL(path, sourceRoot);
  return stripTypeScriptTypes(readFileSync(file, "utf8"))
    .replace(JSON_IMPORT, (_, name: string, json: string) => `const ${name} = ${readFileSync(new URL(json, file), "utf8")};`)
    .replace(/from "@workspace\/schema"/g, 'from "/schema.js"')
    .replace(/from "(\.\.?\/[^"]+)\.ts"/g, 'from "$1.js"');
}

const ENGINES: Record<string, { type: BrowserType; throttle?: number }> = {
  chromium: { type: chromium },
  "chromium-4x": { type: chromium, throttle: 4 },
  webkit: { type: webkit },
  firefox: { type: firefox },
};

const args = process.argv.slice(2);
/**
 * Modes: `micro` (default) times every measurement pair; `accept <table.json>` times the acceptance plan under a
 * candidate table ({ costs, cellFuel, passFuel, edgeCheckNs }) and reports each cell's p95 milliseconds and paid fuel,
 * with the table's hash.
 */
const mode = args[0] === "accept" ? "accept" : "micro";
/** `FUEL_PAIRS=<regex>` times only the pairs whose id matches, for a quick look; derivation needs the full set. */
const pairs = process.env.FUEL_PAIRS ?? null;
const rest = mode === "accept" ? args.slice(1) : args;
const table = mode === "accept" ? JSON.parse(readFileSync(rest[0]!, "utf8")) : null;
const [out, ...names] = mode === "accept" ? rest.slice(1) : rest;
if (out === undefined) {
  console.error("usage: node scripts/fuel-calibration.ts [accept <table.json>] <out-dir> [engine ...]");
  process.exit(2);
}
mkdirSync(out, { recursive: true });
for (const name of names.length > 0 ? names : Object.keys(ENGINES)) {
  const engine = ENGINES[name];
  if (engine === undefined) throw new Error(`unknown engine ${name}`);
  const browser = await engine.type.launch();
  const page = await browser.newPage();
  page.on("console", (message) => console.error(`[${name}] ${message.text()}`));
  await page.route("http://localhost:4319/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (path === "") return route.fulfill({ contentType: "text/html", headers: isolation, body: "<!doctype html><title>calibration</title>" });
    const body = path === "schema.js" ? schemaModule : servedModule(path.replace(/\.js$/, ".ts"));
    return route.fulfill({ contentType: "text/javascript", headers: isolation, body });
  });
  await page.goto("http://localhost:4319/");
  if (engine.throttle !== undefined) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: engine.throttle });
  }
  const started = Date.now();
  const result = await page.evaluate(`(async () => {
    const m = await import("/bench/calibrate.js");
    const progress = (done, total, id) => console.log(done + "/" + total + " " + (id ?? ""));
    if (${JSON.stringify(mode)} === "accept") {
      const table = ${JSON.stringify(table)};
      const cells = m.acceptanceTimes(() => performance.now(), table.costs, table.cellFuel, table.edgeCheckNs, undefined, (done, total) => { if (done % 50 === 0 || done === total) progress(done, total); });
      return { isolated: self.crossOriginIsolated, tableHash: m.tableHash(table), edgeCheckNs: table.edgeCheckNs, cells };
    }
    const pairs = ${JSON.stringify(pairs)};
    const specs = pairs === null ? undefined : m.MICRO_SPECS.filter((spec) => new RegExp(pairs).test(spec.id));
    return { isolated: self.crossOriginIsolated, ...m.runMicro(() => performance.now(), specs, { progress }) };
  })()`);
  writeFileSync(
    `${out}/${name}${mode === "accept" ? "-accept" : ""}.json`,
    JSON.stringify({ engine: name, mode, browser: browser.version(), throttle: engine.throttle ?? 1, cpu: cpus()[0]?.model, os: `${platform()} ${release()}`, seconds: (Date.now() - started) / 1000, ...(result as object) }),
  );
  console.error(`[${name}] done in ${Math.round((Date.now() - started) / 1000)} s`);
  await browser.close();
}
