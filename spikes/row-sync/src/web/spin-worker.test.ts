import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The worker installs its handler on the global scope when imported, so the test stands in for a worker's scope.
type Scope = { onmessage: ((event: { data: unknown }) => void) | null; postMessage: (message: unknown) => void };
const scope = globalThis as unknown as Scope;
const posted = vi.fn();
let saved: Pick<Scope, "postMessage"> | undefined;

beforeAll(async () => {
  saved = { postMessage: scope.postMessage };
  scope.postMessage = posted;
  await import("./spin-worker.ts");
});

afterAll(() => {
  scope.onmessage = null;
  if (saved) scope.postMessage = saved.postMessage;
});

describe("positive", () => {
  it("runs the requested work and posts its time", () => {
    posted.mockClear();
    scope.onmessage!({ data: 1_000 });
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ ok: true, ms: expect.any(Number), result: expect.any(Number) }));
  });
});

describe("negative", () => {
  it("posts an error instead of throwing when the count is invalid", () => {
    posted.mockClear();
    scope.onmessage!({ data: "lots" });
    expect(posted).toHaveBeenCalledWith({ ok: false, error: expect.stringContaining("iterations must be") });
  });
});

describe("edge cases", () => {
  it("handles the smallest amount of work, one iteration", () => {
    posted.mockClear();
    scope.onmessage!({ data: 1 });
    expect(posted.mock.calls[0]![0]).toMatchObject({ ok: true });
  });
});
