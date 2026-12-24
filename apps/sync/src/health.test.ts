import { afterEach, describe, expect, it, vi } from "vitest";
import { asksHealth, HEALTH_KEEP_MS, HEALTH_PATH, HEALTH_WAIT_MS, healthCheck } from "./health.ts";

/** What a monitor outside is told of the page service (decision 0137). */
type Query = Parameters<typeof healthCheck>[0]["query"];
function database(answers: Array<() => Promise<unknown>>) {
  const asked: unknown[] = [];
  const query = ((sql: unknown) => {
    asked.push(sql);
    return (answers[asked.length - 1] ?? answers.at(-1)!)();
  }) as unknown as Query;
  return { pool: { query }, asked };
}
const up = async () => ({ rows: [] });
const down = async () => Promise.reject(new Error("refused"));
const UP = { ok: true, database: "up" };
const DOWN = { ok: false, database: "down" };

afterEach(() => void vi.useRealTimers());

describe("positive", () => {
  it("says it's up when the database answers", async () => {
    const { pool, asked } = database([up]);
    expect(await healthCheck(pool)()).toEqual(UP);
    expect(asked).toEqual(["SELECT 1"]);
  });

  it("knows a plain request for the check, with or without a query", () => {
    for (const method of ["GET", "HEAD"]) for (const url of [HEALTH_PATH, `${HEALTH_PATH}?x=1`, `${HEALTH_PATH}?`]) expect(asksHealth(method, url), `${method} ${url}`).toBe(true);
  });
});

describe("negative", () => {
  it("says it's down when the database refuses, with nothing of why", async () => {
    expect(await healthCheck(database([down]).pool)()).toEqual(DOWN);
  });

  it("says it's down when asking fails before there is anything to wait for", async () => {
    const pool = { query: (() => { throw new Error("pool ended"); }) as unknown as Query };
    expect(await healthCheck(pool)()).toEqual(DOWN);
  });

  it("gives up on a database that hangs", async () => {
    vi.useFakeTimers();
    let said: unknown;
    void healthCheck(database([() => new Promise(() => {})]).pool)().then((h) => (said = h));
    await vi.advanceTimersByTimeAsync(HEALTH_WAIT_MS - 1);
    expect(said).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(said).toEqual(DOWN);
  });

  it("takes no other address or method for the check", () => {
    for (const [method, url] of [["POST", HEALTH_PATH], [undefined, HEALTH_PATH], ["GET", undefined], ["GET", "/"], ["GET", "/sync"], ["GET", `${HEALTH_PATH}/`], ["GET", `${HEALTH_PATH}y`], ["GET", "/health"], ["GET", `/x?${HEALTH_PATH}`]] as const) {
      expect(asksHealth(method, url), `${method} ${url}`).toBe(false);
    }
  });
});

describe("edge cases", () => {
  it("asks the database once for everyone who asks at the same time and just after, then again", async () => {
    let at = 1_000;
    const { pool, asked } = database([up, down, up]);
    const health = healthCheck(pool, { now: () => at });
    expect(await Promise.all([health(), health(), health()])).toEqual([UP, UP, UP]);
    at += HEALTH_KEEP_MS - 1;
    expect(await health()).toEqual(UP);
    expect(asked).toHaveLength(1);
    at += 1;
    expect(await health()).toEqual(DOWN);
    at += HEALTH_KEEP_MS;
    expect(await health()).toEqual(UP);
    expect(asked).toHaveLength(3);
  });

  it("asks again after the clock is set back, rather than keep an old answer", async () => {
    let at = 1_000_000;
    const { pool, asked } = database([up, down]);
    const health = healthCheck(pool, { now: () => at });
    await health();
    at = 5;
    expect(await health()).toEqual(DOWN);
    expect(asked).toHaveLength(2);
  });

  it("asks a database that hangs only once, and says it's up again when that answer comes", async () => {
    vi.useFakeTimers();
    let at = 0;
    let answer!: (value: unknown) => void;
    const { pool, asked } = database([() => new Promise((resolve) => (answer = resolve)), up]);
    const health = healthCheck(pool, { now: () => at });
    for (let i = 0; i < 10; i++) {
      const said = health();
      await vi.advanceTimersByTimeAsync(HEALTH_WAIT_MS);
      expect(await said).toEqual(DOWN);
      at += HEALTH_KEEP_MS;
    }
    expect(asked).toHaveLength(1);
    const said = health();
    answer({ rows: [] });
    expect(await said).toEqual(UP);
    at += HEALTH_KEEP_MS;
    expect(await health()).toEqual(UP);
    expect(asked).toHaveLength(2);
  });

  it("leaves no timer behind once the database has answered, and none unhandled when it fails too late", async () => {
    vi.useFakeTimers();
    await healthCheck(database([up]).pool)();
    expect(vi.getTimerCount()).toBe(0);
    let fail!: (error: Error) => void;
    const answer = healthCheck(database([() => new Promise((_, reject) => (fail = reject))]).pool, { waitMs: 10 })();
    await vi.advanceTimersByTimeAsync(10);
    expect(await answer).toEqual(DOWN);
    fail(new Error("too late"));
    await vi.advanceTimersByTimeAsync(0);
  });
});
