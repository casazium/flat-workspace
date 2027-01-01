import { nothing, type Measured, type Timed } from "./numbers.ts";

/** Keeps times and failures while measuring, and drops them while people are still arriving. */
export class Recorder {
  private on = false;
  private kept: Measured = nothing();

  start(): void {
    this.kept = nothing();
    this.on = true;
  }
  stop(): Measured {
    this.on = false;
    return this.kept;
  }
  time(what: Timed, ms: number): void {
    if (this.on) (this.kept.times[what] ??= []).push(ms);
  }
  fail(what: string): void {
    if (this.on) this.kept.failed[what] = (this.kept.failed[what] ?? 0) + 1;
  }
  lag(ms: number): void {
    if (this.on) this.kept.lagMs.push(ms);
  }
}
