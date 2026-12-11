import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParseJob } from "../types.ts";
import { handleJob } from "./handler.ts";

/** The browser's worker script, run against a stubbed worker scope. */
async function load() {
  const posted: unknown[] = [];
  const scope = { onmessage: null as ((event: { data: ParseJob }) => void) | null, postMessage: (r: unknown) => posted.push(r) };
  vi.stubGlobal("onmessage", null);
  vi.stubGlobal("postMessage", scope.postMessage);
  vi.resetModules();
  await import("./import-worker.ts");
  return { posted, onmessage: (globalThis as unknown as { onmessage: (event: { data: ParseJob }) => void }).onmessage };
}
const job = (path: string, text: string, format: ParseJob["format"] = "markdown"): ParseJob => ({ path, format, bytes: new TextEncoder().encode(text) });
afterEach(() => vi.unstubAllGlobals());

describe("positive", () => {
  it("answers each job with the handler's result", async () => {
    const { posted, onmessage } = await load();
    onmessage({ data: job("a.md", "# Hi\n") });
    onmessage({ data: job("t.csv", "a\n1\n", "csv") });
    expect(posted).toEqual([handleJob(job("a.md", "# Hi\n")), handleJob(job("t.csv", "a\n1\n", "csv"))]);
  });
});

describe("negative", () => {
  it("answers a file the handler refuses with the refusal, not a throw", async () => {
    const { posted, onmessage } = await load();
    const deep = job("deep.html", `${"<div>".repeat(200_000)}x`, "html");
    expect(() => onmessage({ data: deep })).not.toThrow();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toEqual(handleJob(deep));
  });
});

describe("edge cases", () => {
  it("answers an empty file", async () => {
    const { posted, onmessage } = await load();
    onmessage({ data: job("empty.md", "") });
    expect(posted).toEqual([handleJob(job("empty.md", ""))]);
  });
});
