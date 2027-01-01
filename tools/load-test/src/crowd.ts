import { together, type Measured } from "./numbers.ts";
import { randomFrom } from "./numbers.ts";
import { Person, Room, type PersonOptions } from "./person.ts";
import { Recorder } from "./recorder.ts";
import type { Team } from "./teams.ts";

/** One thread's share of the people. It also watches how late its own timers run, which says whether its times can be believed. */
export type CrowdOptions = Pick<PersonOptions, "site"> & Partial<Pick<PersonOptions, "restMs" | "keyMs" | "giveUpMs" | "fetcher">> & { seed: number };

export const LAG_EVERY_MS = 100;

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
      this.recorder.lag(Math.max(0, now - due));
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
        const person = new Person({ ...options, account, room, recorder: this.recorder, random: randomFrom(seed + this.people.length) });
        this.people.push(person);
        this.lives.push(person.live(this.stopper.signal, (overMs * i++) / total));
      }
    }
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
export type Ask = { ask: "add"; teams: Team[]; overMs: number } | { ask: "start" } | { ask: "stop" } | { ask: "leave" };
export type Answer = { measured: Measured; here: number; errors: string[] };

export function answerer(crowd: Crowd): (ask: Ask) => Promise<Answer | null> {
  return async (ask) => {
    if (ask.ask === "add") crowd.add(ask.teams, ask.overMs);
    else if (ask.ask === "start") crowd.recorder.start();
    else if (ask.ask === "stop") return { measured: crowd.recorder.stop(), here: crowd.here, errors: crowd.errors };
    else await crowd.stop();
    return null;
  };
}

export const merge = (answers: readonly Answer[]): Answer => ({
  measured: together(answers.map((a) => a.measured)),
  here: answers.reduce((sum, a) => sum + a.here, 0),
  errors: [...new Set(answers.flatMap((a) => a.errors))],
});
