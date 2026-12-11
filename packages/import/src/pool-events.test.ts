import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParseJob } from "./types.ts";

/** Node's worker events, without real threads: what each event makes of the file in flight. */
const workers: FakeThread[] = [];
class FakeThread extends EventEmitter {
  options: unknown;
  posted: ParseJob[] = [];
  terminated = 0;
  constructor(_url: URL, options: unknown) {
    super();
    this.options = options;
    workers.push(this);
  }
  postMessage(job: ParseJob): void {
    this.posted.push(job);
  }
  terminate(): Promise<number> {
    this.terminated++;
    return Promise.resolve(1);
  }
}
vi.mock("node:worker_threads", () => ({ Worker: FakeThread }));
const { ParsePool } = await import("./pool.ts");

const job: ParseJob = { path: "a.md", format: "markdown", bytes: new TextEncoder().encode("x") };
afterEach(() => {
  workers.length = 0;
});

describe("positive", () => {
  it("makes threads with the memory and stack limits, and passes results through", async () => {
    const pool = new ParsePool({ size: 1, memoryMb: 64 });
    expect(workers[0]!.options).toMatchObject({ resourceLimits: { maxOldGenerationSizeMb: 64 } });
    const running = pool.run(job);
    workers[0]!.emit("message", { ok: true, pages: [] });
    expect(await running).toEqual({ ok: true, pages: [] });
    await pool.close();
    expect(workers[0]!.terminated).toBe(1);
  });
});

describe("negative", () => {
  it("names a crash that isn't running out of memory, with its message", async () => {
    const pool = new ParsePool({ size: 1 });
    const running = pool.run(job);
    workers[0]!.emit("error", new Error("segfault-ish"));
    expect(await running).toMatchObject({ ok: false, backstop: true, reason: { code: "parse-crashed" } });
    expect(JSON.stringify(await running)).toContain("segfault-ish");
    expect(workers).toHaveLength(2);
    await pool.close();
  });

  it("names running out of memory, and a thread that just exits", async () => {
    const pool = new ParsePool({ size: 1 });
    const first = pool.run(job);
    workers[0]!.emit("error", Object.assign(new Error("oom"), { code: "ERR_WORKER_OUT_OF_MEMORY" }));
    expect(await first).toMatchObject({ reason: { code: "parse-out-of-memory" } });
    const second = pool.run(job);
    workers[1]!.emit("exit", 1);
    expect(await second).toMatchObject({ reason: { code: "parse-exited" } });
    await pool.close();
  });
});

describe("edge cases", () => {
  it("counts an error then the exit that follows as one failure", async () => {
    const pool = new ParsePool({ size: 1 });
    const running = pool.run(job);
    workers[0]!.emit("error", new Error("boom"));
    workers[0]!.emit("exit", 1);
    await running;
    expect(pool.replaced).toBe(1);
    expect(workers).toHaveLength(2);
    await pool.close();
  });
});
