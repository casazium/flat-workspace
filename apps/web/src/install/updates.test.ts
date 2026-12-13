import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as worker from "../offline/sw.ts";
import { ASK_VERSION, FRONT_MS, HOUR_MS, TIDY, TIDY_MS, watchVersions, type WorkerContainer } from "./updates.ts";

/** Learning of a new version (M1b PR 1). Timers are the test's; message ports are real, so answers are waited for. */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});
/** Ports deliver outside the faked timers. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A worker that says it is `version`, or says nothing. */
const workerOf = (version: unknown, sent: unknown[] = []) => ({
  postMessage: (message: unknown, transfer?: Transferable[]) => {
    sent.push(message);
    if (message === ASK_VERSION && version !== undefined) (transfer![0] as MessagePort).postMessage(version);
  },
});
function setup(version = "v1", { registered = true, fails = false } = {}) {
  const listeners = new Map<string, (event: MessageEvent) => void>();
  let updates = 0;
  const container = {
    controller: null as ReturnType<typeof workerOf> | null,
    addEventListener: (type: string, listener: (event: MessageEvent) => void) => void listeners.set(type, listener),
    getRegistration: async () => (registered ? { update: async () => (updates++, fails ? Promise.reject(new TypeError("offline")) : undefined) } : undefined),
    startMessages: vi.fn(),
  };
  let shown: () => void = () => {};
  const doc = { visibilityState: "visible" as DocumentVisibilityState, addEventListener: ((_: string, listener: () => void) => void (shown = listener)) as Document["addEventListener"] };
  const news: boolean[] = [];
  watchVersions(container as unknown as WorkerContainer, version, doc, (ready) => news.push(ready));
  return {
    container,
    news,
    updates: () => updates,
    changeTo: async (next: ReturnType<typeof workerOf> | null) => {
      container.controller = next;
      listeners.get("controllerchange")!({} as MessageEvent);
      await settle();
    },
    message: (data: unknown, ports: unknown[] = []) => listeners.get("message")!({ data, ports } as unknown as MessageEvent),
    show: async (state: DocumentVisibilityState) => {
      doc.visibilityState = state;
      shown();
      await settle();
    },
  };
}

describe("positive", () => {
  it("uses the worker's words for what they say to each other", () => {
    expect([ASK_VERSION, TIDY]).toEqual([worker.ASK_VERSION, worker.TIDY]);
  });

  it("tells of a new version when a worker of another one takes over, and takes it back if the page's returns", async () => {
    const s = setup();
    await s.changeTo(workerOf("v2"));
    expect(s.news).toEqual([true]);
    await s.changeTo(workerOf("v1"));
    expect(s.news).toEqual([true, false]);
  });

  it("looks when the app comes to the front, and every hour while it's open", async () => {
    const s = setup();
    await vi.advanceTimersByTimeAsync(FRONT_MS);
    expect(s.updates()).toBe(0);
    await s.show("visible");
    expect(s.updates()).toBe(1);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(s.updates()).toBe(2);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(s.updates()).toBe(3);
  });

  it("says which version the page runs when the worker asks", () => {
    const s = setup("v7");
    const said: unknown[] = [];
    s.message(ASK_VERSION, [{ postMessage: (m: unknown) => said.push(m) }]);
    expect(said).toEqual(["v7"]);
    expect(s.container.startMessages).toHaveBeenCalledTimes(1);
  });

  it("asks the worker to clear out old files once the page has settled, and every hour", async () => {
    const s = setup();
    const sent: unknown[] = [];
    s.container.controller = workerOf("v1", sent);
    await vi.advanceTimersByTimeAsync(TIDY_MS - 1);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([TIDY]);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(sent).toEqual([TIDY, TIDY]);
  });
});

describe("negative", () => {
  it("is no news on a first visit, when the worker that takes over is the page's own version", async () => {
    const s = setup("v1");
    await s.changeTo(workerOf("v1"));
    expect(s.news).toEqual([false]);
  });

  it("is no news while a newer page runs under an older worker, nor when that worker is replaced by the page's own", async () => {
    const s = setup("v2");
    s.container.controller = workerOf("v1");
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    await settle();
    expect(s.news).toEqual([]);
    await s.changeTo(workerOf("v2"));
    expect(s.news).toEqual([false]);
  });

  it("says nothing for a worker that doesn't answer, answers nonsense, or has gone", async () => {
    const s = setup();
    await s.changeTo(workerOf(undefined));
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    await s.changeTo(workerOf(7));
    await s.changeTo(null);
    s.message("something else", []);
    s.message(ASK_VERSION, []);
    expect(s.news).toEqual([]);
  });
});

describe("edge cases", () => {
  it("looks at most once a minute however often the app comes forward, and not as it goes back", async () => {
    const s = setup();
    await s.show("visible");
    expect(s.updates()).toBe(0);
    await vi.advanceTimersByTimeAsync(FRONT_MS);
    await s.show("hidden");
    expect(s.updates()).toBe(0);
    for (let i = 0; i < 5; i++) await s.show("visible");
    expect(s.updates()).toBe(1);
  });

  it("carries on when looking fails, and when no worker is registered", async () => {
    const s = setup("v1", { fails: true });
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);
    await settle();
    expect(s.updates()).toBe(2);
    const none = setup("v1", { registered: false });
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    await settle();
    expect(none.news).toEqual([]);
  });

  it("goes by the last worker when two take over before the first has answered", async () => {
    const s = setup("v1");
    s.container.controller = workerOf("v2");
    const first = s.changeTo(s.container.controller);
    const second = s.changeTo(workerOf("v1"));
    await Promise.all([first, second]);
    expect(s.news).toEqual([false]);
  });
});
