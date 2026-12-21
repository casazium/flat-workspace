import { extension } from "../paths.ts";
import type { Outcome, ReportItem } from "../types.ts";

/**
 * Fidelity scoring (design section 10), with no Node imports, so the import check can score a team's own export in
 * the browser the same way the fidelity suite scores the golden files.
 */

const VALUE: Record<Outcome, number> = { exact: 1, approximate: 0.5, skipped: 0, failed: 0 };
/** 1 per block or inline construct, 5 per column type and view, 10 per relation, rollup and formula (our format's). */
export const weightOf = (construct: string): number =>
  construct === "relation" || construct === "rollup" || construct === "formula" ? 10 : construct.startsWith("column:") || construct.startsWith("view:") ? 5 : 1;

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

/** Weighted mean over constructs, by `weightOf`. */
export function formatScore(scores: ConstructScores): number {
  let value = 0;
  let weight = 0;
  for (const [construct, score] of Object.entries(scores)) {
    value += score * weightOf(construct);
    weight += weightOf(construct);
  }
  return weight === 0 ? 0 : Math.round((value / weight) * 10_000) / 10_000;
}

export type FormatScores = Record<"markdown" | "html" | "csv", number | null>;

/** A score per format over the files of that format (by extension); null for a format with no files. */
export function scoresByFormat(items: readonly ReportItem[]): FormatScores {
  const out = {} as FormatScores;
  for (const format of ["markdown", "html", "csv"] as const) {
    const mine = items.filter((i) => formatOfFile(i.file) === format);
    out[format] = mine.length === 0 ? null : formatScore(constructScores(mine));
  }
  return out;
}

/** The scores the import check shows beside a team's result (import-check plan, section 5), per format. */
export type Published = {
  formats: Record<"markdown" | "html" | "csv", { score: number; fixtures: number }>;
  csvColumns: { right: number; total: number };
};
