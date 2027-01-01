import { LIMITS, nothing, percentile, type Measured, type Timed } from "./numbers.ts";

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

/** How far back `lately` looks at everything together, and at each kind by itself, of which there is less. */
export const LATELY_MS = 10_000;
export const KIND_MS = 30_000;
export type Share = { late: number; of: number };
/** One kind of thing: how many of the late ones failed, and the longest a slow one took or has been going, in milliseconds (0 for none). */
export type Kind = Share & { failed: number; slowest: number };
/** How much went on a moment ago, and how much of it was late or failed. `trouble` is how many people had each other sort of trouble, as far back as the kinds. */
export type Lately = Share & { kinds: Partial<Record<Timed, Kind>>; trouble: Record<string, number> };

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
  /** What ended, measuring or not, and whether it was late. */
  private ended: Array<{ at: number; late: boolean; failed: boolean; what: Timed; ms: number }> = [];
  /** When each person last had trouble of another sort, and which: they try again every second, and are one person all the same. */
  private readonly troubled = new Map<string, { at: number; why: string }>();

  start(now = performance.now()): void {
    this.kept = nothing();
    this.lags = [];
    this.from = now;
    this.until = Infinity;
  }

  begin(what: Timed, at = performance.now()): Attempt {
    const attempt = new Attempt(what, at, (a, ms, why) => {
      if (!this.going.delete(a)) return;
      if (ms !== null || why !== null) this.ended.push({ at: performance.now(), late: why !== null || ms! > LIMITS[a.what], failed: why !== null, what: a.what, ms: ms ?? 0 });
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
  note(why: string, who: string, now = performance.now()): void {
    this.troubled.set(who, { at: now, why });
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

  /** The last moments, also while people arrive: what ended, and what has been going for too long already. */
  lately(now = performance.now()): Lately {
    this.ended = this.ended.filter((e) => e.at > now - KIND_MS);
    const kinds: Lately["kinds"] = {};
    const all = { late: 0, of: 0 };
    const add = (share: Share, late: boolean) => {
      share.of++;
      if (late) share.late++;
    };
    const addKind = (what: Timed, late: boolean, failed: boolean, ms: number) => {
      const kind = (kinds[what] ??= { late: 0, of: 0, failed: 0, slowest: 0 });
      add(kind, late);
      if (failed) kind.failed++;
      else if (late) kind.slowest = Math.max(kind.slowest, Math.round(ms));
    };
    for (const { at, late, failed, what, ms } of this.ended) {
      addKind(what, late, failed, ms);
      if (at > now - LATELY_MS) add(all, late);
    }
    for (const a of this.going) {
      if (now - a.at <= LIMITS[a.what]) continue;
      addKind(a.what, true, false, now - a.at);
      add(all, true);
    }
    const trouble: Lately["trouble"] = {};
    for (const { at, why } of this.troubled.values()) {
      if (at > now - LATELY_MS) add(all, true);
      if (at > now - KIND_MS) trouble[why] = (trouble[why] ?? 0) + 1;
    }
    return { ...all, kinds, trouble };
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
