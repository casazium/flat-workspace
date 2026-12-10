import { describe, expect, it, vi } from "vitest";
import { BrowserParsePool, type WebWorkerLike } from "./browser-pool.ts";
import type { ParseJob } from "./types.ts";
import { handleJob, type JobResult } from "./worker/handler.ts";

/** A fake Web Worker: answers each job by running the real handler, unless told to hang or crash. */
class FakeWorker implements WebWorkerLike {
  static made: FakeWorker[] = [];
  onmessage: ((event: { data: JobResult }) => void) | null = null;
  onerror: ((event: { message?: string; preventDefault?: () => void }) => void) | null = null;
  terminated = false;
  received: string[] = [];
  private readonly behave: (job: ParseJob, self: FakeWorker) => void;
  constructor(behave: (job: ParseJob, self: FakeWorker) => void = (job, self) => queueMicrotask(() => self.onmessage?.({ data: handleJob(job) }))) {
    this.behave = behave;
    FakeWorker.made.push(this);
  }
  postMessage(job: ParseJob): void {
    this.received.push(job.path);
    this.behave(job, this);
  }
  terminate(): void {
    this.terminated = true;
  }
}
const job = (path: string, text = "# Hello\n"): ParseJob => ({ path, format: "markdown", bytes: new TextEncoder().encode(text) });
const fresh = () => {
  FakeWorker.made = [];
  return FakeWorker.made;
};

describe("positive", () => {
  it("parses jobs in a worker, one at a time with the default single worker", async () => {
    const made = fresh();
    const pool = new BrowserParsePool(() => new FakeWorker());
    const results = await Promise.all([pool.run(job("a.md")), pool.run(job("b.md"))]);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(made).toHaveLength(1);
    expect(made[0]!.received).toEqual(["a.md", "b.md"]);
    await pool.close();
    expect(made[0]!.terminated).toBe(true);
  });

  it("uses as many workers as asked for", async () => {
    const made = fresh();
    const pool = new BrowserParsePool(() => new FakeWorker(), { size: 3 });
    await Promise.all(["a", "b", "c"].map((p) => pool.run(job(`${p}.md`))));
    expect(made).toHaveLength(3);
    expect(made.map((w) => w.received.length)).toEqual([1, 1, 1]);
    await pool.close();
  });
});

describe("negative", () => {
  it("fails only the file whose worker crashed, as a backstop, and replaces the worker", async () => {
    const made = fresh();
    let prevented = 0;
    const crash = (j: ParseJob, self: FakeWorker) =>
      j.path === "bad.md" ? queueMicrotask(() => self.onerror?.({ message: "boom", preventDefault: () => prevented++ })) : queueMicrotask(() => self.onmessage?.({ data: handleJob(j) }));
    const pool = new BrowserParsePool(() => new FakeWorker(crash));
    const [bad, good] = await Promise.all([pool.run(job("bad.md")), pool.run(job("good.md"))]);
    expect(bad).toMatchObject({ ok: false, backstop: true, reason: { code: "parse-crashed" } });
    expect(JSON.stringify(bad)).toContain("boom");
    expect(good.ok).toBe(true);
    expect(prevented).toBe(1);
    expect(pool.replaced).toBe(1);
    expect(made[0]!.terminated).toBe(true);
    expect(made[1]!.received).toEqual(["good.md"]);
    await pool.close();
  });

  it("stops a worker past its deadline and fails its file", async () => {
    fresh();
    const pool = new BrowserParsePool(() => new FakeWorker(() => {}), { deadlineMs: 5 });
    expect(await pool.run(job("slow.md"))).toMatchObject({ ok: false, backstop: true, reason: { code: "parse-timed-out" } });
    expect(pool.replaced).toBe(1);
    await pool.close();
  });

  it("refuses bad pool use", async () => {
    expect(() => new BrowserParsePool(() => new FakeWorker(), { size: 0 })).toThrow(RangeError);
    const pool = new BrowserParsePool(() => new FakeWorker());
    await pool.close();
    await expect(pool.run(job("a.md"))).rejects.toThrow("pool is closed");
  });
});

describe("edge cases", () => {
  it("names a crash that came without a message, and copes without preventDefault", async () => {
    fresh();
    const pool = new BrowserParsePool(() => new FakeWorker((_j, self) => queueMicrotask(() => self.onerror?.({}))));
    const result = await pool.run(job("a.md"));
    expect(JSON.stringify(result)).toContain("worker error");
    await pool.close();
  });

  it("ignores a crash reported after the pool closed, and a message from a replaced worker", async () => {
    const made = fresh();
    const pool = new BrowserParsePool(() => new FakeWorker(() => {}), { deadlineMs: 5 });
    await pool.run(job("slow.md"));
    // The replaced worker answers late: nothing is waiting for it, and nothing breaks.
    made[0]!.onmessage?.({ data: handleJob(job("late.md")) });
    await pool.close();
    made[1]!.onerror?.({ message: "after close" });
    expect(pool.replaced).toBe(1);
    expect(made).toHaveLength(2);
  });

  it("leaves no timer behind when closed with a parse in flight", async () => {
    fresh();
    vi.useFakeTimers();
    try {
      const pool = new BrowserParsePool(() => new FakeWorker(() => {}), { deadlineMs: 1_000 });
      void pool.run(job("slow.md"));
      expect(vi.getTimerCount()).toBe(1);
      await pool.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops its workers when closed with a parse in flight, and its deadline no longer fires", async () => {
    const made = fresh();
    const pool = new BrowserParsePool(() => new FakeWorker(() => {}), { deadlineMs: 20 });
    let settled = false;
    void pool.run(job("slow.md")).then(() => (settled = true));
    await pool.close();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(made).toHaveLength(1);
    expect(made[0]!.terminated).toBe(true);
    expect(pool.replaced).toBe(0);
    expect(settled).toBe(false);
  });

  it("parses an empty file and one past its own size check the same as Node's worker would", async () => {
    fresh();
    const pool = new BrowserParsePool(() => new FakeWorker());
    expect((await pool.run(job("empty.md", ""))).ok).toBe(true);
    expect(await pool.run(job("deep.md", "> ".repeat(5_000) + "x"))).toEqual(handleJob(job("deep.md", "> ".repeat(5_000) + "x")));
    await pool.close();
  });
});
