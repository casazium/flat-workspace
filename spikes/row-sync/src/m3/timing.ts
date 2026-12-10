import type pg from "pg";
import { until } from "../engine.ts";
import { resetPages } from "../m2/world.ts";
import type { DatabaseClient } from "./client.ts";
import { insertDatabase, insertProperty, insertRows, resetM3, tenProperties } from "./world.ts";

/**
 * First-sync timing for M3's rows (docs/design/m3-databases.md, "Sync": PR 1 measures 10,000 rows of ten properties,
 * and the cap). One run: open a fresh device, and stop the clock when it holds every row.
 */
export async function firstSync(open: () => Promise<DatabaseClient>, rows: number, timeoutMs: number): Promise<number> {
  if (!Number.isInteger(rows) || rows < 0) throw new RangeError("rows must be a whole number");
  const started = performance.now();
  const device = await open();
  try {
    await until(async () => (await device.count("row_values")) >= rows, `${rows} rows on a new device`, timeoutMs, { intervalMs: 10 });
    return performance.now() - started;
  } finally {
    await device.close();
  }
}

/** Median and 95th percentile (nearest rank) of some timings, in whole ms. */
export function summarize(ms: readonly number[]): { median: number; p95: number } {
  if (ms.length === 0) throw new RangeError("no timings");
  const sorted = [...ms].sort((a, b) => a - b);
  const rank = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const mid = sorted.length / 2;
  const median = sorted.length % 2 === 1 ? sorted[Math.floor(mid)]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { median: Math.round(median), p95: Math.round(rank(0.95)) };
}

export type BenchOptions = {
  db: pg.ClientBase;
  open: () => Promise<DatabaseClient>;
  sizes: readonly number[];
  runs?: number;
  timeoutMs?: number;
  log?: (line: string) => void;
  /** Runs after the warm-up sync, before the timed ones: the bench compacts PowerSync's storage here (section 10). */
  afterWarmUp?: () => void | Promise<void>;
};
export type BenchRow = { rows: number; median: number; p95: number; runs: number };

/**
 * For each size: reset the spike's database to one database of ten properties holding that many rows, sync it once
 * (a warm-up that also waits for replication), run `afterWarmUp`, then time `runs` fresh devices. Logs a Markdown table.
 */
export async function benchFirstSync({ db, open, sizes, runs = 5, timeoutMs = 300_000, log = console.log, afterWarmUp }: BenchOptions): Promise<BenchRow[]> {
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError("runs must be a positive integer");
  const out: BenchRow[] = [];
  log("| Rows | Median ms | p95 ms | Runs |\n| --- | --- | --- | --- |");
  for (const rows of sizes) {
    await resetPages(db);
    await resetM3(db);
    await insertDatabase(db, "dbA", "ws-a");
    for (const [i, p] of tenProperties().entries()) await insertProperty(db, "ws-a", "dbA", p, String(i));
    await insertRows(db, "ws-a", "dbA", rows);
    await firstSync(open, rows, timeoutMs);
    await afterWarmUp?.();
    const ms: number[] = [];
    for (let i = 0; i < runs; i++) ms.push(await firstSync(open, rows, timeoutMs));
    const row = { rows, ...summarize(ms), runs };
    out.push(row);
    log(`| ${rows.toLocaleString("en")} | ${row.median} | ${row.p95} | ${runs} |`);
  }
  return out;
}
