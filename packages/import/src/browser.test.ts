import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importFiles as inBrowser, browserHost, checkDrop, checkReport, LIMITS, READER_VERSION, toMarkdown } from "./browser.ts";
import { importFiles as inNode } from "./node.ts";
import { because } from "./reasons.ts";
import type { ParseJob } from "./types.ts";
import { handleJob } from "./worker/handler.ts";

/**
 * The browser entry under Node, with `Worker` stubbed by one that runs the real handler. The real Web Worker is
 * covered by the parity test in apps/web, in three engines; this covers the entry's own wiring.
 */
type Made = { url: string; options: unknown; jobs: string[]; terminated: boolean };
let made: Made[] = [];
let answer: (job: ParseJob) => unknown;

class StubWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  private readonly record: Made;
  constructor(url: URL, options: unknown) {
    this.record = { url: url.href, options, jobs: [], terminated: false };
    made.push(this.record);
  }
  postMessage(job: ParseJob): void {
    this.record.jobs.push(job.path);
    queueMicrotask(() => this.onmessage?.({ data: answer(job) }));
  }
  terminate(): void {
    this.record.terminated = true;
  }
}
const f = (path: string, text: string) => ({ path, bytes: new TextEncoder().encode(text) });

beforeEach(() => {
  made = [];
  answer = handleJob;
  vi.stubGlobal("Worker", StubWorker);
});
afterEach(() => vi.unstubAllGlobals());

describe("positive", () => {
  it("imports in one module worker and gives Node's bundle", async () => {
    const input = [f("a.md", "# A\n\n[b](b.md)\n"), f("b.md", "B"), f("t.csv", "x,y\n1,2\n")];
    expect(JSON.stringify(await inBrowser(input))).toBe(JSON.stringify(await inNode(input, { workers: 1 })));
    expect(made).toHaveLength(1);
    expect(made[0]!.url).toMatch(/\/worker\/import-worker\.ts$/);
    expect(made[0]!.options).toEqual({ type: "module" });
    expect(made[0]!.jobs.sort()).toEqual(["a.md", "b.md", "t.csv"]);
    expect(made[0]!.terminated).toBe(true);
  });

  it("exports what the check page needs", () => {
    expect(typeof checkReport).toBe("function");
    expect(typeof toMarkdown).toBe("function");
    expect(READER_VERSION).toBeTruthy();
    expect(LIMITS.workerDeadlineMs).toBeGreaterThan(0);
  });
});

describe("positive, the check", () => {
  it("checks a drop under the browser profile in one worker, journalling and then clearing", async () => {
    const begun: string[] = [];
    const record = { begin: (p: string) => begun.push(p), end: () => begun.push("end"), interrupted: () => null };
    const result = await checkDrop([{ path: "a.md", file: new Blob(["# A"]) }, { path: "p.png", file: new Blob(["png"]) }], { journal: record });
    expect(result.bundle.pages.map((p) => p.title)).toEqual(["A"]);
    expect(result.bundle.attachments).toEqual([expect.objectContaining({ path: "p.png", contentHash: null })]);
    expect(begun).toEqual(["a.md", "a.md", "end"]);
    expect(made).toHaveLength(1);
  });
});

describe("negative", () => {
  it("fails only the file whose worker answered with a crash", async () => {
    answer = (job) => (job.path === "bad.md" ? { ok: false, reason: because("parse-crashed", { message: "stub crash" }), backstop: true } : handleJob(job));
    const bundle = await inBrowser([f("bad.md", "x"), f("good.md", "fine")]);
    const text = JSON.stringify(bundle);
    expect(text).toContain("stub crash");
    const reports = JSON.stringify(bundle.report.items.filter((r) => JSON.stringify(r).includes("good.md")));
    expect(reports).not.toContain("stub crash");
  });
});

describe("edge cases", () => {
  it("takes more workers when asked, and ignores a memory limit it can't enforce", async () => {
    await inBrowser([f("a.md", "a"), f("b.md", "b")], { workers: 2, memoryMb: 1 });
    expect(made).toHaveLength(2);
    const pool = browserHost.pool({ size: 1, memoryMb: 1 });
    expect(made).toHaveLength(3);
    await pool.close();
  });

  it("imports nothing from nothing without a worker doing any work", async () => {
    const bundle = await inBrowser([]);
    expect(JSON.stringify(bundle)).toBe(JSON.stringify(await inNode([], { workers: 1 })));
    expect(made.every((m) => m.jobs.length === 0)).toBe(true);
  });
});
