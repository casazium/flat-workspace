import type { Answer, Ask } from "./crowd.ts";
import { merge } from "./crowd.ts";
import { LIMITS, percentile, TIMED, verdict, type Measured, type Timed, type Verdict } from "./numbers.ts";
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
  wait: (ms: number) => Promise<void>;
  /** Starts watching the server's processor and memory; what it returns stops and answers. */
  watch: () => () => Promise<Usage | null>;
  /** After each step, with all so far, so that nothing measured is lost if a later one breaks. */
  tell: (line: string, done: readonly Step[]) => void;
};

/** "10,20,40": growing, and no more than there are teams. */
export function sizesFrom(text: string, most: number): number[] {
  const sizes = text.split(",").map(Number);
  if (sizes.some((n, i) => !Number.isInteger(n) || n < 1 || (i > 0 && n <= sizes[i - 1]!))) throw new RangeError(`sizes must be whole numbers that grow, not ${JSON.stringify(text)}`);
  if (sizes.at(-1)! > most) throw new RangeError(`there are ${most} teams, not ${sizes.at(-1)}`);
  return sizes;
}

/**
 * Adds teams step by step and measures each. Stops after the first step that is too much: what is past it says little,
 * and a struggling server shouldn't be pushed further.
 */
export async function steps({ teams, sizes, threads, arriveMs, settleMs, measureMs, wait, watch, tell }: StepsOptions): Promise<Step[]> {
  const done: Step[] = [];
  let there = 0;
  try {
    for (const size of sizes) {
      const shares = threads.map((): Team[] => []);
      for (let i = there; i < size; i++) shares[i % threads.length]!.push(teams[i]!);
      await Promise.all(threads.map((thread, i) => thread({ ask: "add", teams: shares[i]!, overMs: arriveMs })));
      there = size;
      await wait(arriveMs + settleMs);
      const stopWatching = watch();
      await Promise.all(threads.map((thread) => thread({ ask: "start" })));
      await wait(measureMs);
      const answers = await Promise.all(threads.map((thread) => thread({ ask: "stop" })));
      const usage = await stopWatching();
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
    await Promise.allSettled(threads.map((thread) => thread({ ask: "leave" })));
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
