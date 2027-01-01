import type { Recorder } from "./recorder.ts";

/**
 * How long a change takes to reach teammates. Whoever makes one puts it up with who should see it; each teammate's
 * device takes itself off when it has it. Anyone still up after `lostMs` didn't get it in time, which is a failure.
 */
export class Board {
  private readonly up = new Map<string, { at: number; waiting: Set<string>; timer: ReturnType<typeof setTimeout> }>();
  private readonly recorder: Recorder;
  private readonly what: "cellSeen" | "typed";
  private readonly lostMs: number;

  constructor(recorder: Recorder, what: "cellSeen" | "typed", lostMs = 30_000) {
    this.recorder = recorder;
    this.what = what;
    this.lostMs = lostMs;
  }

  put(key: string, people: Iterable<string>, at = performance.now()): void {
    const waiting = new Set(people);
    if (waiting.size === 0) return;
    const timer = setTimeout(() => {
      for (const _ of waiting) this.recorder.fail(`${this.what} never arrived`);
      this.up.delete(key);
    }, this.lostMs);
    timer.unref();
    this.up.set(key, { at, waiting, timer });
  }

  saw(key: string, person: string, now = performance.now()): void {
    const item = this.up.get(key);
    if (item === undefined || !item.waiting.delete(person)) return;
    this.recorder.time(this.what, now - item.at);
    if (item.waiting.size === 0) this.drop(key);
  }

  /** Someone closed the app or the page: nothing is expected of them any more. */
  gone(person: string): void {
    for (const [key, item] of this.up) {
      item.waiting.delete(person);
      if (item.waiting.size === 0) this.drop(key);
    }
  }

  /** The change was refused, so nobody will get it. */
  drop(key: string): void {
    const item = this.up.get(key);
    if (item !== undefined) clearTimeout(item.timer);
    this.up.delete(key);
  }

  get keys(): string[] {
    return [...this.up.keys()];
  }
}
