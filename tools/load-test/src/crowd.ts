import { nothing, randomFrom, TIMED, together, type Measured } from "./numbers.ts";
import { GIVE_UP_MS, Person, Room, type PersonOptions } from "./person.ts";
import { Recorder, type Lately, type Share } from "./recorder.ts";
import type { Team } from "./teams.ts";

/** One thread's share of the people. It also watches how late its own timers run, which says whether its times can be believed. */
export type CrowdOptions = Pick<PersonOptions, "site"> & Partial<Pick<PersonOptions, "restMs" | "keyMs" | "giveUpMs" | "fetcher">> & { seed: number };

export const LAG_EVERY_MS = 100;
/** A stall holds up everything due in it, so a timer this late counts for each tick it swallowed, not once. */
export function lates(ms: number): number[] {
  return Array.from({ length: Math.floor(Math.max(0, ms) / LAG_EVERY_MS) + 1 }, (_, i) => Math.max(0, ms) - i * LAG_EVERY_MS);
}

export class Crowd {
  readonly recorder = new Recorder();
  private readonly options: CrowdOptions;
  private readonly stopper = new AbortController();
  private readonly people: Person[] = [];
  private readonly lives: Promise<void>[] = [];
  private readonly lagTimer: ReturnType<typeof setInterval>;

  constructor(options: CrowdOptions) {
    this.options = options;
    let due = performance.now() + LAG_EVERY_MS;
    this.lagTimer = setInterval(() => {
      const now = performance.now();
      for (const late of lates(now - due)) this.recorder.lag(late);
      due = now + LAG_EVERY_MS;
    }, LAG_EVERY_MS);
  }

  /** The teams' people arrive one after another over `overMs`. */
  add(teams: readonly Team[], overMs: number): void {
    const { seed, ...options } = this.options;
    const total = teams.reduce((sum, t) => sum + t.people.length, 0);
    let i = 0;
    for (const team of teams) {
      const room = new Room(team, this.recorder);
      for (const account of team.people) {
        const person = new Person({ ...options, account, room, recorder: this.recorder, leaving: this.stopper.signal, random: randomFrom(seed + this.people.length) });
        this.people.push(person);
        this.lives.push(person.live(this.stopper.signal, (overMs * i++) / total));
      }
    }
  }

  get giveUpMs(): number {
    return this.options.giveUpMs ?? GIVE_UP_MS;
  }

  /** How many have the app open and up to date. */
  get here(): number {
    return this.people.filter((p) => p.isHere).length;
  }

  /** A few of the things that went wrong last, without repeats. */
  get errors(): string[] {
    return [...new Set(this.people.flatMap((p) => p.lastError ?? []))].slice(0, 5);
  }

  async stop(): Promise<void> {
    this.stopper.abort();
    await Promise.all(this.lives);
    clearInterval(this.lagTimer);
  }
}

/** What the main program asks of a thread, and what it says back. */
export type Ask = { ask: "add"; teams: Team[]; overMs: number } | { ask: "start" } | { ask: "look" } | { ask: "stop"; waitMs?: number } | { ask: "leave" };
export type Answer = { measured: Measured; here: number; errors: string[]; lately: Lately };

export function answerer(crowd: Crowd): (ask: Ask) => Promise<Answer | null> {
  return async (ask) => {
    if (ask.ask === "add") crowd.add(ask.teams, ask.overMs);
    else if (ask.ask === "start") crowd.recorder.start();
    else if (ask.ask === "look") return { measured: nothing(), here: crowd.here, errors: crowd.errors, lately: crowd.recorder.lately() };
    else if (ask.ask === "stop") {
      const here = crowd.here;
      return { measured: await crowd.recorder.stop(ask.waitMs ?? crowd.giveUpMs), here, errors: crowd.errors, lately: crowd.recorder.lately() };
    }
    else await crowd.stop();
    return null;
  };
}

const sum = (shares: readonly Share[]): Share => ({ late: shares.reduce((n, s) => n + s.late, 0), of: shares.reduce((n, s) => n + s.of, 0) });
function counts(parts: ReadonlyArray<Record<string, number>>): Record<string, number> {
  const all: Record<string, number> = {};
  for (const part of parts) for (const [why, n] of Object.entries(part)) all[why] = (all[why] ?? 0) + n;
  return all;
}
export const merge = (answers: readonly Answer[]): Answer => ({
  measured: together(answers.map((a) => a.measured)),
  here: answers.reduce((sum, a) => sum + a.here, 0),
  errors: [...new Set(answers.flatMap((a) => a.errors))],
  lately: {
    ...sum(answers.map((a) => a.lately)),
    kinds: Object.fromEntries(
      TIMED.flatMap((what) => {
        const shares = answers.flatMap((a) => a.lately.kinds[what] ?? []);
        return shares.length === 0 ? [] : [[what, { ...sum(shares), failed: shares.reduce((n, s) => n + s.failed, 0), slowest: Math.max(...shares.map((s) => s.slowest)) }]];
      }),
    ),
    trouble: counts(answers.map((a) => a.lately.trouble)),
  },
});
