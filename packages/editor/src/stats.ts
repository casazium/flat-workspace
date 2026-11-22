/** Summary statistics for benchmark samples. Spike A reports the median and p95 of 10 runs. */
export type Summary = { runs: number; median: number; p95: number; min: number; max: number };

/** Nearest-rank percentile of already-sorted samples, p in (0, 100]. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new RangeError("no samples");
  if (!(p > 0 && p <= 100)) throw new RangeError("p must be in (0, 100]");
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[rank - 1] as number;
}

export function summarize(samples: readonly number[]): Summary {
  if (samples.length === 0) throw new RangeError("no samples");
  if (samples.some((s) => !Number.isFinite(s) || s < 0)) throw new RangeError("samples must be finite and non-negative");
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return { runs: sorted.length, median, p95: percentile(sorted, 95), min: sorted[0] as number, max: sorted.at(-1) as number };
}

export const round = (n: number, digits = 1): number => Math.round(n * 10 ** digits) / 10 ** digits;
