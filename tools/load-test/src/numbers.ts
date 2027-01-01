/**
 * What the load test measures, and what counts as too slow. Nothing here touches the network, so the verdict can be
 * tested on its own.
 */

/** The same numbers every time for the same seed, so two runs do the same work. */
export function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What is timed, and the longest the slowest twentieth may take, in milliseconds. */
export const LIMITS = {
  /** The app opening: account, tokens, the workspace's rows, and a page. */
  start: 5_000,
  /** A page opened from the sidebar. */
  open: 2_000,
  /** From the last key pressed to "Saved". */
  saved: 1_000,
  /** From the last key pressed to a teammate on the page having it. */
  typed: 1_000,
  /** A changed cell, sent and answered. */
  cell: 1_000,
  /** From the changed cell being sent to a teammate's device having it. */
  cellSeen: 2_000,
  search: 1_000,
} as const;
export type Timed = keyof typeof LIMITS;
export const TIMED = Object.keys(LIMITS) as Timed[];

/** At most this share of each kind of thing may fail. One failure alone is never too much: it may be chance. */
export const MAX_FAILED = 0.01;
/** If this program itself falls this far behind (99th percentile), its times can't be believed. */
export const MAX_LAG_MS = 200;
/** Fewer times than this say nothing about the slowest twentieth. */
export const FEWEST = 20;

export type Times = Partial<Record<Timed, number[]>>;
/** `notes` says why things failed, and what else went wrong; `lagMs` is how late this program's own timers ran. */
export type Measured = { times: Times; failed: Partial<Record<Timed, number>>; notes: Record<string, number>; lagMs: number };
export const nothing = (): Measured => ({ times: {}, failed: {}, notes: {}, lagMs: 0 });

/** The value that `share` of the values are at or under; null for none. */
export function percentile(values: readonly number[], share: number): number | null {
  if (!(share >= 0 && share <= 1)) throw new RangeError("a share is from 0 to 1");
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;
}

export function together(parts: readonly Measured[]): Measured {
  const all = nothing();
  for (const part of parts) {
    for (const name of TIMED) {
      const times = part.times[name];
      if (times !== undefined) all.times[name] = (all.times[name] ?? []).concat(times);
      const failed = part.failed[name];
      if (failed !== undefined) all.failed[name] = (all.failed[name] ?? 0) + failed;
    }
    for (const [why, n] of Object.entries(part.notes)) all.notes[why] = (all.notes[why] ?? 0) + n;
    // The worst thread's: its people's times are in there with the rest.
    all.lagMs = Math.max(all.lagMs, part.lagMs);
  }
  return all;
}

export type Verdict = { result: "fine" | "too much" | "unsure"; why: string[] };

/** Whether the server kept up. "unsure" when this program didn't, or when too little happened to tell. */
export function verdict({ times, failed, lagMs }: Measured): Verdict {
  const slow: string[] = [];
  const broken: string[] = [];
  let done = 0;
  for (const name of TIMED) {
    const list = times[name] ?? [];
    const fails = failed[name] ?? 0;
    done += list.length;
    if (fails > 1 && fails / (fails + list.length) > MAX_FAILED) broken.push(`${name}: ${fails} of ${fails + list.length} failed`);
    // A kind of work that is rare isn't a reason to doubt the rest; the table shows how many there were.
    if (list.length < FEWEST) continue;
    const ms = percentile(list, 0.95)!;
    if (ms > LIMITS[name]) slow.push(`${name}: ${Math.round(ms)} ms, over ${LIMITS[name]}`);
  }
  // Failing is failing, whatever the program's own lag; only slowness can be its own fault.
  if (broken.length > 0) return { result: "too much", why: broken.concat(slow) };
  if (lagMs > MAX_LAG_MS) return { result: "unsure", why: [`this program itself fell ${Math.round(lagMs)} ms behind`, ...slow] };
  if (slow.length > 0) return { result: "too much", why: slow };
  if (done < FEWEST) return { result: "unsure", why: [`only ${done} things were timed`] };
  return { result: "fine", why: [] };
}
