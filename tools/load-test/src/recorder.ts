import { nothing, percentile, type Measured, type Timed } from "./numbers.ts";

/** One thing someone is waiting for. It ends once: done, failed, or given up because they left. */
export class Attempt {
  readonly what: Timed;
  readonly at: number;
  private readonly end: (attempt: Attempt, ms: number | null, why: string | null) => void;
  constructor(what: Timed, at: number, end: (attempt: Attempt, ms: number | null, why: string | null) => void) {
    this.what = what;
    this.at = at;
    this.end = end;
  }
  done(ms = performance.now() - this.at): void {
    this.end(this, ms, null);
  }
  fail(why: string): void {
    this.end(this, null, why);
  }
  cancel(): void {
    this.end(this, null, null);
  }
}

/**
 * Counts what began while measuring, however late it ends. What began before belongs to people arriving; what is still
 * going when measuring stops is waited for, since leaving it out would leave out just what went wrong.
 */
export class Recorder {
  private from = Infinity;
  private until = Infinity;
  private kept: Measured = nothing();
  private lags: number[] = [];
  private readonly going = new Set<Attempt>();
  private waiting: (() => void) | null = null;

  start(now = performance.now()): void {
    this.kept = nothing();
    this.lags = [];
    this.from = now;
    this.until = Infinity;
  }

  begin(what: Timed, at = performance.now()): Attempt {
    const attempt = new Attempt(what, at, (a, ms, why) => {
      if (!this.going.delete(a)) return;
      if (this.counts(a)) {
        if (ms !== null) (this.kept.times[a.what] ??= []).push(ms);
        else if (why !== null) this.failed(a.what, why);
      }
      this.look();
    });
    this.going.add(attempt);
    return attempt;
  }

  /** Something worth telling that isn't a failure by itself: whoever is refused fails to open the app, or is missed. */
  note(why: string, now = performance.now()): void {
    if (now >= this.from && now < this.until) this.kept.notes[why] = (this.kept.notes[why] ?? 0) + 1;
  }

  lag(ms: number, now = performance.now()): void {
    if (now >= this.from && now < this.until) this.lags.push(ms);
  }

  /** Measuring ends now; the answer comes once everything that began has ended, or has failed by taking over `waitMs`. */
  async stop(waitMs = 0): Promise<Measured> {
    this.until = performance.now();
    if (this.left().length > 0 && waitMs > 0) {
      let timer: ReturnType<typeof setTimeout>;
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
        timer = setTimeout(resolve, waitMs);
      }).finally(() => clearTimeout(timer));
      this.waiting = null;
    }
    for (const attempt of this.left()) attempt.fail("never ended");
    this.kept.lagMs = percentile(this.lags, 0.99) ?? 0;
    this.from = Infinity;
    return this.kept;
  }

  private counts(a: Attempt): boolean {
    return a.at >= this.from && a.at < this.until;
  }
  private left(): Attempt[] {
    return [...this.going].filter((a) => this.counts(a));
  }
  private look(): void {
    if (this.waiting !== null && this.left().length === 0) this.waiting();
  }
  private failed(what: Timed, why: string): void {
    this.kept.failed[what] = (this.kept.failed[what] ?? 0) + 1;
    this.kept.notes[`${what}: ${why}`] = (this.kept.notes[`${what}: ${why}`] ?? 0) + 1;
  }
}
