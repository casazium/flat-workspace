import type { PowerSyncBackendConnector } from "@powersync/common";
import { describe, expect, it } from "vitest";
import { fingerprint, reopenRun, runQueries, spin, syncRun, until, VIEW_SQL, type BenchDb, type Clock } from "./bench.ts";

/** A clock that only moves when told to, so every timing in these tests is exact. */
function fakeClock(): Clock & { advance: (ms: number) => void } {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

type FakeOptions = { ids?: string[]; rows?: number; pendingPolls?: number; written?: number; firstSyncAborts?: boolean };

/** A fake database whose every call costs a known number of milliseconds on the fake clock. */
function fakeDb(clock: ReturnType<typeof fakeClock>, { ids = ["a", "b"], rows = 10, pendingPolls = 2, written = 1, firstSyncAborts = false }: FakeOptions = {}) {
  const calls: string[] = [];
  let polls = 0;
  const db = {
    init: async () => {
      calls.push("init");
      clock.advance(50);
    },
    connect: async () => {
      calls.push("connect");
      clock.advance(10);
    },
    waitForFirstSync: async ({ signal }: { signal: AbortSignal }) => {
      calls.push("waitForFirstSync");
      clock.advance(300);
      if (firstSyncAborts) Object.defineProperty(signal, "aborted", { value: true });
    },
    getAll: async (sql: string) => {
      calls.push(sql === VIEW_SQL ? "view" : sql);
      clock.advance(7);
      return ids.map((id) => ({ id }));
    },
    get: async () => ({ n: rows }),
    execute: async (sql: string, params: unknown[]) => {
      calls.push(`execute ${String(params[1])}`);
      clock.advance(3);
      return { rows: { length: written, _array: [], item: () => null }, rowsAffected: written, insertId: undefined, sql };
    },
    getUploadQueueStats: async () => ({ count: polls++ < pendingPolls ? 1 : 0 }),
  };
  return { db: db as unknown as BenchDb, calls };
}

const connector = {} as PowerSyncBackendConnector;

describe("positive", () => {
  it("syncRun times each phase in order and reports the view's rows", async () => {
    const clock = fakeClock();
    const { db, calls } = fakeDb(clock);
    const result = await syncRun(db, connector, { queryRuns: 3, writeId: "db-a-r1", timeoutMs: 1_000, clock });
    expect(calls).toEqual(["init", "connect", "waitForFirstSync", "view", "view", "view", "view", "execute db-a-r1"]);
    expect(result).toEqual({
      openMs: 50,
      initialSyncMs: 310,
      rows: 10,
      query: { first: 7, samples: [7, 7, 7], resultRows: 2, fingerprint: fingerprint(["a", "b"]) },
      localWriteMs: 3,
      uploadMs: 3 + 10, // two polls of 5 ms each while the queue still holds the edit
    });
  });

  it("reopenRun opens without connecting and times the first view from the start of opening", async () => {
    const clock = fakeClock();
    const { db, calls } = fakeDb(clock, { ids: ["x"] });
    expect(await reopenRun(db, clock)).toEqual({ openMs: 50, firstQueryMs: 57, rows: 10, fingerprint: fingerprint(["x"]) });
    expect(calls).not.toContain("connect");
  });

  it("fingerprint is stable and depends on the order of ids", () => {
    expect(fingerprint(["a", "b"])).toBe(fingerprint(["a", "b"]));
    expect(fingerprint(["a", "b"])).not.toBe(fingerprint(["b", "a"]));
    expect(fingerprint(["a", "b"])).toMatch(/^2:[0-9a-f]{8}$/);
  });

  it("spin does the work and times it with the clock it is given", () => {
    let t = 100;
    const { ms, result } = spin(1_000, () => (t += 25));
    expect(ms).toBe(25);
    expect(result).toBeGreaterThan(0);
  });
});

describe("negative", () => {
  it("syncRun fails when the edited row isn't on the device", async () => {
    const clock = fakeClock();
    const { db } = fakeDb(clock, { written: 0 });
    await expect(syncRun(db, connector, { queryRuns: 1, writeId: "missing", timeoutMs: 1_000, clock })).rejects.toThrow("row missing isn't on this device");
  });

  it("syncRun fails when the first sync doesn't finish in time", async () => {
    const clock = fakeClock();
    const { db } = fakeDb(clock, { firstSyncAborts: true });
    await expect(syncRun(db, connector, { queryRuns: 1, writeId: "r", timeoutMs: 1_000, clock })).rejects.toThrow("no first sync within 1000 ms");
  });

  it("syncRun fails when the edit never uploads", async () => {
    const clock = fakeClock();
    const { db } = fakeDb(clock, { pendingPolls: Number.POSITIVE_INFINITY });
    await expect(syncRun(db, connector, { queryRuns: 1, writeId: "r", timeoutMs: 100, clock })).rejects.toThrow("timed out after 100 ms waiting for the edit to upload");
  });

  it("runQueries and spin refuse counts that aren't whole and positive", async () => {
    const clock = fakeClock();
    const { db } = fakeDb(clock);
    for (const runs of [0, -1, 1.5, Number.NaN]) await expect(runQueries(db, runs, clock)).rejects.toThrow("queryRuns must be");
    for (const n of [0, 2.5]) expect(() => spin(n, () => 0)).toThrow("iterations must be");
  });
});

describe("edge cases", () => {
  it("an empty view has its own fingerprint and zero rows", async () => {
    const clock = fakeClock();
    const { db } = fakeDb(clock, { ids: [] });
    const times = await runQueries(db, 1, clock);
    expect(times.resultRows).toBe(0);
    expect(times.fingerprint).toBe("0:811c9dc5");
  });

  it("fingerprint separates ids, so joining them differently doesn't collide", () => {
    expect(fingerprint(["ab", "c"])).not.toBe(fingerprint(["a", "bc"]));
    expect(fingerprint(["é", "🙂"])).toMatch(/^2:/);
  });

  it("an edit that is already uploaded when first checked costs no polling", async () => {
    const clock = fakeClock();
    const { db } = fakeDb(clock, { pendingPolls: 0 });
    const result = await syncRun(db, connector, { queryRuns: 1, writeId: "r", timeoutMs: 1_000, clock });
    expect(result.uploadMs).toBe(result.localWriteMs);
  });

  it("until returns at once when the condition already holds, and checks once more at the deadline", async () => {
    const clock = fakeClock();
    let checks = 0;
    await until(async () => (checks++, true), "x", 0, clock);
    expect(checks).toBe(1);
    checks = 0;
    await expect(until(async () => (checks++, false), "never", 10, clock, 5)).rejects.toThrow("waiting for never");
    expect(checks).toBe(3); // at 0, 5 and 10 ms
  });
});
