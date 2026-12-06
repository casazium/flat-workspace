import { round, summarize } from "@workspace/editor/stats";
import type { ReopenResult, SyncResult } from "../../web/bench.ts";

/** One storage configuration measured in one browser: the samples the browser runner collects, and its table. */
export type Config = { browser: string; vfs: string; worker: boolean; throttle: number };
export type Samples = { config: Config; sync: SyncResult[]; reopen: ReopenResult[] };
export type Spin = { browser: string; throttle: number; pageMs: number; workerMs: number };

export const label = ({ browser, vfs, worker, throttle }: Config): string =>
  `${browser}${throttle > 1 ? ` at ${throttle}× CPU throttle` : ""}, ${vfs}${worker ? "" : " without a worker"}`;

const line = (name: string, values: readonly number[]): string => {
  if (values.length === 0) throw new RangeError(`no samples for ${name}`);
  const s = summarize(values);
  return `| ${name} | ${round(s.median)} | ${round(s.p95)} |`;
};

/** Markdown tables in the spike log's format: one per configuration, medians and p95 in milliseconds. */
export function formatReport(all: readonly Samples[], spins: readonly Spin[], rows: number): string {
  const out: string[] = [];
  for (const { config, sync, reopen } of all) {
    if (sync.length === 0 || reopen.length === 0) throw new RangeError(`no runs for ${label(config)}`);
    const query = sync.flatMap((r) => r.query.samples);
    const resultRows = sync[0]!.query.resultRows;
    out.push(`**${label(config)}** (${sync.length} runs)`, "", "| Measure | Median (ms) | p95 (ms) |", "| --- | --- | --- |");
    out.push(line("Open the local database (fresh device)", sync.map((r) => r.openMs)));
    out.push(line(`Initial sync, ${rows} rows`, sync.map((r) => r.initialSyncMs)));
    out.push(line(`Filter + sort view, first run (${resultRows} rows)`, sync.map((r) => r.query.first)));
    out.push(line(`Filter + sort view, warm (${query.length} runs)`, query));
    out.push(line("Local edit", sync.map((r) => r.localWriteMs)));
    out.push(line("Local edit reaches Postgres", sync.map((r) => r.uploadMs)));
    out.push(line("Reopen: open the local database", reopen.map((r) => r.openMs)));
    out.push(line("Reopen: view on screen from the local copy", reopen.map((r) => r.firstQueryMs)));
    out.push("");
  }
  if (spins.length > 0) {
    out.push("**Does the CPU throttle reach workers?** The same fixed work, on the page and in a dedicated worker:", "");
    out.push("| Browser | Throttle | Page (ms) | Worker (ms) |", "| --- | --- | --- | --- |");
    for (const s of spins) out.push(`| ${s.browser} | ${s.throttle}× | ${round(s.pageMs)} | ${round(s.workerMs)} |`);
    out.push("");
  }
  return out.join("\n");
}
