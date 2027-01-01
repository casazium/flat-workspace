import { LIMITS } from "./numbers.ts";
import type { Attempt, Recorder } from "./recorder.ts";

/**
 * How long a change takes to reach teammates. Whoever makes one puts it up with who should see it; each teammate's
 * device takes itself off when it has it. Anyone still up after `lostMs` didn't get it in time, which is a failure.
 */
export class Board {
  private readonly up = new Map<string, { waiting: Map<string, Attempt>; timer: ReturnType<typeof setTimeout> }>();
  private readonly recorder: Recorder;
  private readonly what: "cellSeen" | "typed";
  private readonly lostMs: number;

  constructor(recorder: Recorder, what: "cellSeen" | "typed", lostMs = 30_000) {
    this.recorder = recorder;
    this.what = what;
    this.lostMs = lostMs;
  }

  put(key: string, people: Iterable<string>, at = performance.now()): void {
    const waiting = new Map([...people].map((p) => [p, this.recorder.begin(this.what, at)]));
    if (waiting.size === 0) return;
    const timer = setTimeout(() => {
      this.up.delete(key);
      for (const attempt of waiting.values()) attempt.fail("never arrived");
    }, this.lostMs);
    timer.unref();
    this.up.set(key, { waiting, timer });
  }

  saw(key: string, person: string, now = performance.now()): void {
    const item = this.up.get(key);
    const attempt = item?.waiting.get(person);
    if (item === undefined || attempt === undefined) return;
    item.waiting.delete(person);
    if (item.waiting.size === 0) this.drop(key);
    attempt.done(now - attempt.at);
  }

  /** Someone closed the app or the page: nothing more is expected of them, but what was already late was late. */
  gone(person: string, now = performance.now()): void {
    for (const [key, item] of this.up) {
      const attempt = item.waiting.get(person);
      if (attempt !== undefined && now - attempt.at > LIMITS[this.what]) attempt.fail("late, and they left");
      else attempt?.cancel();
      item.waiting.delete(person);
      if (item.waiting.size === 0) this.drop(key);
    }
  }

  /** The change was refused, so nobody will get it. */
  drop(key: string): void {
    const item = this.up.get(key);
    if (item === undefined) return;
    clearTimeout(item.timer);
    this.up.delete(key);
    for (const attempt of item.waiting.values()) attempt.cancel();
  }

  get keys(): string[] {
    return [...this.up.keys()];
  }
}
