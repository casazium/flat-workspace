import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { extension } from "../paths.ts";
import type { ImportBundle, ImportInput, Outcome, ReportItem } from "../types.ts";

/** Fidelity scoring (design section 10). Scores come from labels that the golden match has verified. */

const VALUE: Record<Outcome, number> = { exact: 1, approximate: 0.5, skipped: 0, failed: 0 };
export const weightOf = (construct: string): number => (construct.startsWith("column:") ? 5 : 1);

export const formatOfFile = (file: string): "markdown" | "html" | "csv" | "other" => {
  const ext = extension(file);
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "csv" || ext === "tsv") return "csv";
  return "other";
};

export type ConstructScores = Record<string, number>;

/** Score per construct: exact 1, approximate 0.5, skipped or failed 0, averaged over occurrences. */
export function constructScores(items: readonly ReportItem[]): ConstructScores {
  const totals = new Map<string, { value: number; count: number }>();
  for (const item of items) {
    const t = totals.get(item.construct) ?? { value: 0, count: 0 };
    t.value += VALUE[item.outcome] * item.count;
    t.count += item.count;
    totals.set(item.construct, t);
  }
  const out: ConstructScores = {};
  for (const key of [...totals.keys()].sort()) {
    const t = totals.get(key)!;
    out[key] = Math.round((t.value / t.count) * 10_000) / 10_000;
  }
  return out;
}

/** Weighted mean over constructs: 1 for blocks and inline constructs, 5 for database columns. */
export function formatScore(scores: ConstructScores): number {
  let value = 0;
  let weight = 0;
  for (const [construct, score] of Object.entries(scores)) {
    value += score * weightOf(construct);
    weight += weightOf(construct);
  }
  return weight === 0 ? 0 : Math.round((value / weight) * 10_000) / 10_000;
}

export const FIXTURE_ROOT = new URL("../../../../fixtures/open-formats/", import.meta.url).pathname;
export const BASELINE_PATH = join(FIXTURE_ROOT, "fidelity-baseline.json");

export type Fixture = { id: string; format: string; input: ImportInput; expected: Expected };
export type Expected = {
  pages?: Record<string, { title: string; parent: string | null; outline: string[] }>;
  databases?: Record<string, { columns: { name: string; type: string; confidence: string; format?: string }[]; rows?: number }>;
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
