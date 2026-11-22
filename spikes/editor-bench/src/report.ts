import { round, summarize, type Summary } from "@workspace/editor/stats";
import type { Phases } from "./bench.ts";

/** Spike A pass/fail targets (docs/tasks.md). */
export const TARGETS = { firstPaintMs: 150, interactiveMs: 400 } as const;

export type Sample = {
  browser: string;
  mode: string;
  cv: boolean;
  firstPaintMs: number;
  interactiveMs: number;
  phases: Phases;
  heapBytes: number | null;
};
export type LatencySample = { browser: string; position: string; ms: number };

export type LoadRow = {
  browser: string;
  mode: string;
  firstPaint: Summary;
  interactive: Summary;
  phases: Phases;
  heapMB: number | null;
  pass: boolean;
};
export type LatencyRow = { browser: string; position: string; latency: Summary };

const PHASE_KEYS = ["decodeMs", "validateMs", "buildMs", "paintMs"] as const;

const groupBy = <T>(items: readonly T[], key: (t: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item]);
  return groups;
};

/** "tiptap", or "tiptap+cv" when content-visibility was on. */
export const modeLabel = (s: Pick<Sample, "mode" | "cv">): string => (s.cv ? `${s.mode}+cv` : s.mode);

/** One row per browser and mode. A row passes when both medians meet the targets. */
export function loadRows(samples: readonly Sample[]): LoadRow[] {
  if (samples.length === 0) throw new RangeError("no samples");
  return [...groupBy(samples, (s) => `${s.browser}\u0000${modeLabel(s)}`).values()].map((group) => {
    const first = group[0] as Sample;
    const firstPaint = summarize(group.map((s) => s.firstPaintMs));
    const interactive = summarize(group.map((s) => s.interactiveMs));
    const heaps = group.map((s) => s.heapBytes).filter((h): h is number => h !== null);
    const phases = Object.fromEntries(
      PHASE_KEYS.map((k) => [k, summarize(group.map((s) => s.phases[k])).median]),
    ) as Phases;
    return {
      browser: first.browser,
      mode: modeLabel(first),
      firstPaint,
      interactive,
      phases,
      heapMB: heaps.length ? round(summarize(heaps).median / 1024 / 1024) : null,
      pass: firstPaint.median <= TARGETS.firstPaintMs && interactive.median <= TARGETS.interactiveMs,
    };
  });
}

export function latencyRows(samples: readonly LatencySample[]): LatencyRow[] {
  if (samples.length === 0) throw new RangeError("no samples");
  return [...groupBy(samples, (s) => `${s.browser}\u0000${s.position}`).values()].map((group) => ({
    browser: (group[0] as LatencySample).browser,
    position: (group[0] as LatencySample).position,
    latency: summarize(group.map((s) => s.ms)),
  }));
}

const cell = (s: Summary) => `${round(s.median)} / ${round(s.p95)}`;

/** Markdown tables for the spike log. */
export function formatReport(load: readonly LoadRow[], latency: readonly LatencyRow[]): string {
  const lines = [
    `| Browser | Mode | First paint (ms) | Interactive (ms) | Heap (MB) | Meets ${TARGETS.firstPaintMs} / ${TARGETS.interactiveMs} ms |`,
    "| --- | --- | --- | --- | --- | --- |",
    ...load.map(
      (r) => `| ${r.browser} | ${r.mode} | ${cell(r.firstPaint)} | ${cell(r.interactive)} | ${r.heapMB ?? "n/a"} | ${r.pass ? "yes" : "no"} |`,
    ),
    "",
    "| Browser | Mode | Decode | Validate | Build editor | Layout and paint |",
    "| --- | --- | --- | --- | --- | --- |",
    ...load.map((r) => `| ${r.browser} | ${r.mode} | ${PHASE_KEYS.map((k) => round(r.phases[k])).join(" | ")} |`),
  ];
  if (latency.length > 0) {
    lines.push(
      "",
      "| Browser | Position | Keystroke to painted frame (ms) |",
      "| --- | --- | --- |",
      ...latency.map((r) => `| ${r.browser} | ${r.position} | ${cell(r.latency)} |`),
    );
  }
  return lines.join("\n");
}
