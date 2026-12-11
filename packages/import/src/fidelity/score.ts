import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { folderDatabases } from "../folders.ts";
import type { ImportBundle, ImportInput, JsonValue, Outcome } from "../types.ts";
import { scoresByFormat, type Published } from "./scores.ts";

export { constructScores, formatOfFile, formatScore, scoresByFormat, weightOf, type ConstructScores, type FormatScores, type Published } from "./scores.ts";

/** Fidelity scoring (design section 10). Scores come from labels that the golden match has verified. */

export const FIXTURE_ROOT = new URL("../../../../fixtures/open-formats/", import.meta.url).pathname;
export const BASELINE_PATH = join(FIXTURE_ROOT, "fidelity-baseline.json");

export type Fixture = { id: string; format: string; input: ImportInput; expected: Expected };
export type Expected = {
  pages?: Record<string, { title: string; parent: string | null; outline: string[] }>;
  databases?: Record<string, { columns: { name: string; type: string; confidence: string; format?: string }[]; rows?: number }>;
  /** Folders offered as databases (M4 PR 4), with each row's cells as a person reads them. */
  folders?: Record<string, FolderOutline>;
  /** Everything not listed here must be exact. Keys are "construct"; values are occurrence counts. */
  approximate?: Record<string, number>;
  skipped?: Record<string, number>;
  failed?: Record<string, number>;
};

function walk(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

export function loadFixtures(root = FIXTURE_ROOT): Fixture[] {
  const fixtures: Fixture[] = [];
  for (const format of ["markdown", "html", "csv"]) {
    const formatDir = join(root, format);
    for (const name of readdirSync(formatDir).sort()) {
      const dir = join(formatDir, name);
      if (!statSync(dir).isDirectory()) continue;
      const files = walk(dir).filter((f) => relative(dir, f) !== "expected.json");
      fixtures.push({
        id: `${format}/${name}`,
        format,
        input: files.map((f) => ({ path: relative(dir, f).replaceAll("\\", "/"), bytes: new Uint8Array(readFileSync(f)) })),
        expected: JSON.parse(readFileSync(join(dir, "expected.json"), "utf8")) as Expected,
      });
    }
  }
  return fixtures;
}

/** Non-exact report counts per construct, in the shape expected.json uses. */
export function labelCounts(bundle: ImportBundle, outcome: Outcome): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of bundle.report.items) {
    if (item.outcome === outcome) out[item.construct] = (out[item.construct] ?? 0) + item.count;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export type FolderOutline = { columns: { name: string; type: string; confidence: string }[]; rows: Record<string, (JsonValue | null)[]> };

/** The folders `folderDatabases` offers, readably: option ids become their names, rows are keyed by page path. */
export function folderOutlines(bundle: ImportBundle): Record<string, FolderOutline> {
  const out: Record<string, FolderOutline> = {};
  const paths = new Map(bundle.pages.map((p) => [p.id, p.path]));
  for (const db of folderDatabases(bundle)) {
    const name = (c: number, id: JsonValue | null) => {
      const property = db.columns[c]!.property;
      return property.type === "select" || property.type === "multiSelect" ? (property.options.find((o) => o.id === id)?.name ?? "?") : id;
    };
    out[db.path] = {
      columns: db.columns.map((c) => ({ name: c.property.name, type: c.property.type, confidence: c.confidence })),
      rows: Object.fromEntries(db.rows.map((row) => [paths.get(row.id) ?? "?", row.values.map((v, c) => (Array.isArray(v) ? v.map((id) => name(c, id)) : v === null ? null : name(c, v)))])),
    };
  }
  return out;
}

/** Columns whose inferred type, format and confidence are all as expected. */
export function csvFileCorrect(bundle: ImportBundle, expected: Expected): boolean {
  return Object.entries(expected.databases ?? {}).every(([path, want]) => {
    const db = bundle.databases.find((d) => d.path === path);
    if (!db || db.columns.length !== want.columns.length) return false;
    return want.columns.every((column, i) => {
      const got = db.columns[i]!;
      const format = got.property.type === "number" ? got.property.format : undefined;
      return got.property.name === column.name && got.property.type === column.type && got.confidence === column.confidence && (column.format === undefined || format === column.format);
    });
  });
}

/**
 * Per-format scores over every golden workspace, by file extension as `scoresByFormat` gives a team's own, so the two
 * are measured the same way.
 */
export function publishedScores(runs: readonly { fixture: Fixture; bundle: ImportBundle }[]): Published {
  const byFormat = scoresByFormat(runs.flatMap((r) => r.bundle.report.items));
  const formats = {} as Published["formats"];
  for (const format of ["markdown", "html", "csv"] as const) formats[format] = { score: byFormat[format] ?? 0, fixtures: runs.filter((r) => r.fixture.format === format).length };
  const csv = runs.filter((r) => r.fixture.format === "csv");
  return { formats, csvColumns: { right: csv.filter((r) => csvFileCorrect(r.bundle, r.fixture.expected)).length, total: csv.length } };
}

/** The generated module the web app imports, so the page shows the scores of the build it ships in. */
export const PUBLISHED_PATH = new URL("../check/published.ts", import.meta.url).pathname;
export const publishedModule = (published: Published): string =>
  `// Written by \`pnpm --filter @workspace/import fidelity --write-baseline\`; the fidelity test fails when it's out of date.\nimport type { Published } from "../fidelity/scores.ts";\n\nexport const PUBLISHED: Published = ${JSON.stringify(published, null, 2)};\n`;
