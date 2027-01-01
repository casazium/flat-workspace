import type { Answer, Ask } from "./crowd.ts";
import { merge } from "./crowd.ts";
import { LIMITS, percentile, TIMED, verdict, type Measured, type Timed, type Verdict } from "./numbers.ts";
import { KIND_MS, type Lately, type Share } from "./recorder.ts";
import type { Team } from "./teams.ts";
import type { Usage } from "./usage.ts";

/** One thread, as the main program sees it. */
export type Thread = (ask: Ask) => Promise<Answer | null>;
export type Step = { teams: number; people: number; here: number; verdict: Verdict; times: Record<string, { n: number; half: number; slow: number }>; failed: Measured["failed"]; notes: Record<string, number>; lagMs: number; errors: string[]; usage: Usage | null };

export type StepsOptions = {
  teams: readonly Team[];
  /** How many teams are there at each step, growing. */
  sizes: readonly number[];
  threads: readonly Thread[];
  arriveMs: number;
  settleMs: number;
  measureMs: number;
  /** For a server people use: looks every few seconds, and sends everyone away as soon as it slows down. */
  careful: boolean;
  wait: (ms: number) => Promise<void>;
  /** Starts watching the server's processor and memory; what it returns stops and answers. */
  watch: () => () => Promise<Usage | null>;
  /** After each step, with all so far, so that nothing measured is lost if a later one breaks. */
  tell: (line: string, done: readonly Step[]) => void;
};

/** How often a careful run looks at how things go. */
export const LOOK_MS = 2_000;
/** It stops when this many things were late or failed in the last ten seconds, and they are over this share of all. */
export const LATE = { atLeast: 5, share: 0.1 };
/** Or this many of one kind in the last thirty: what people do most would otherwise hide that, say, no page opens. */
export const LATE_KIND = { atLeast: 3, share: 0.25 };
/** How long it waits at a step's end for what is still going, as nobody looks meanwhile. No limit is longer. */
export const CAREFUL_WAIT_MS = 5_000;
/** How long everyone has to leave by themselves. After that the program ends, and they with it. */
export const LEAVE_MS = 3_000;
/** What is wrong, if anything is. */
function trouble(lately: Lately): string | null {
  const over = (share: Share, { atLeast, share: most }: typeof LATE) => share.late >= atLeast && share.late > share.of * most;
  if (over(lately, LATE)) return `${lately.late} of the last ${lately.of} things were late or failed`;
  for (const what of TIMED) {
    const share = lately.kinds[what];
    if (share !== undefined && over(share, LATE_KIND)) return `${what}: ${share.late} of the last ${share.of} were late or failed`;
  }
  return null;
}
/** What was late or failed in the last half minute, so that whoever reads it knows where to look. */
function lateOnes({ kinds, trouble }: Lately): string {
  const late = TIMED.flatMap((what) => {
    const kind = kinds[what];
    if (kind === undefined || kind.late === 0) return [];
    const failed = kind.failed === 0 ? "" : ` (${kind.failed} failed)`;
    return `${what} ${kind.late} of ${kind.of}${failed}${kind.slowest === 0 ? "" : `, the slowest ${kind.slowest} ms`}`;
  });
  const people = Object.entries(trouble).map(([why, n]) => `${n} ${n === 1 ? "person" : "people"}: ${why}`);
  const all = [...late, ...people];
  return all.length === 0 ? "" : `. In the last ${KIND_MS / 1_000} seconds: ${all.join("; ")}`;
}
/** A careful run that ended before its time. What was measured until then has been told. */
export class Stopped extends Error {}

/** "10,20,40": growing, and no more than there are teams. */
export function sizesFrom(text: string, most: number): number[] {
  const sizes = text.split(",").map(Number);
  if (sizes.some((n, i) => !Number.isInteger(n) || n < 1 || (i > 0 && n <= sizes[i - 1]!))) throw new RangeError(`sizes must be whole numbers that grow, not ${JSON.stringify(text)}`);
  if (sizes.at(-1)! > most) throw new RangeError(`there are ${most} teams, not ${sizes.at(-1)}`);
  return sizes;
}

/**
 * Adds teams step by step and measures each. Stops after the first step that is too much: what is past it says little,
 * and a struggling server shouldn't be pushed further. A careful run also stops in the middle of one, throwing `Stopped`.
 */
export async function steps({ teams, sizes, threads, arriveMs, settleMs, measureMs, careful, wait, watch, tell }: StepsOptions): Promise<Step[]> {
  const done: Step[] = [];
  let there = 0;
  const pause = async (ms: number) => {
    if (!careful) return wait(ms);
    for (let left = ms; left > 0; left -= LOOK_MS) {
      await wait(Math.min(left, LOOK_MS));
      const { lately, errors } = merge((await Promise.all(threads.map((thread) => thread({ ask: "look" })))).filter((a) => a !== null));
      const wrong = trouble(lately);
      if (wrong !== null) throw new Stopped(`stopped with ${there} teams: ${wrong}${lateOnes(lately)}${errors.length === 0 ? "" : ` (${errors.join("; ")})`}`);
    }
  };
  try {
    for (const size of sizes) {
      const shares = threads.map((): Team[] => []);
      for (let i = there; i < size; i++) shares[i % threads.length]!.push(teams[i]!);
      await Promise.all(threads.map((thread, i) => thread({ ask: "add", teams: shares[i]!, overMs: arriveMs })));
      there = size;
      await pause(arriveMs + settleMs);
      const stopWatching = watch();
      let usage: Usage | null = null;
      let answers: Array<Answer | null>;
      try {
        await Promise.all(threads.map((thread) => thread({ ask: "start" })));
        await pause(measureMs);
        answers = await Promise.all(threads.map((thread) => thread(careful ? { ask: "stop", waitMs: CAREFUL_WAIT_MS } : { ask: "stop" })));
      } finally {
        // Also when it stops early: the watcher would keep the program going for ever.
        usage = await stopWatching();
      }
      const { measured, here, errors } = merge(answers.filter((a) => a !== null));
      const people = teams.slice(0, size).reduce((sum, t) => sum + t.people.length, 0);
      const times = Object.fromEntries(
        TIMED.flatMap((name) => {
          const list = measured.times[name] ?? [];
          return list.length === 0 ? [] : [[name, { n: list.length, half: Math.round(percentile(list, 0.5)!), slow: Math.round(percentile(list, 0.95)!) }]];
        }),
      );
      const found = verdict(measured);
      // Everyone who came should still be there; a few are always opening the app again.
      if (here < people * 0.9) {
        found.result = "too much";
        found.why.push(`only ${here} of ${people} people have the app open`);
      }
      const step: Step = { teams: size, people, here, verdict: found, times, failed: measured.failed, notes: measured.notes, lagMs: Math.round(measured.lagMs), errors, usage };
      done.push(step);
      tell(line(step), done);
      if (found.result === "too much") break;
    }
  } finally {
    // A thread that broke can't answer; the others still leave.
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, LEAVE_MS)));
    await Promise.race([Promise.allSettled(threads.map((thread) => thread({ ask: "leave" }))), late]).finally(() => clearTimeout(timer));
  }
  return done;
}

const cpu = (usage: Usage | null) => (usage === null ? "" : `, ${usage.cores.toFixed(1)} processors, ${usage.gb.toFixed(1)} GB`);
export function line(step: Step): string {
  const why = step.verdict.why.length === 0 ? "" : ` (${step.verdict.why.join("; ")})`;
  return `${step.teams} teams, ${step.people} people: ${step.verdict.result}${why}${cpu(step.usage)}`;
}

function cell(step: Step, name: Timed): string {
  const t = step.times[name];
  const failed = step.failed[name] ?? 0;
  if (t === undefined && failed === 0) return "–";
  return `${t?.slow ?? "–"} (${t?.n ?? 0}${failed === 0 ? "" : `, ${failed} failed`})`;
}

/** The steps as a Markdown table: each time is the slowest twentieth's, in milliseconds, and how many there were. */
export function table(done: readonly Step[]): string {
  const head = ["Teams", "People", "Result", ...TIMED.map((t) => `${t} (≤ ${LIMITS[t]})`), "Processors", "Memory"];
  const rows = done.map((s) => [
    s.teams,
    s.people,
    s.verdict.result,
    ...TIMED.map((t) => cell(s, t)),
    s.usage?.cores.toFixed(1) ?? "–",
    s.usage === null ? "–" : `${s.usage.gb.toFixed(1)} GB`,
  ]);
  return [head, head.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
}
