import { testDatabase } from "@workspace/db/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AiRefusal, chargeReserved, noticeLimits, reserve, settle, sweep, type ReserveInput } from "./meter.ts";

/**
 * M6 PR 2c (decision 0082): one person's managed AI is limited per UTC day across workspaces, and a workspace's owners
 * and admins are told in their inbox at 80% and 100% of the month's limit, once each.
 */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const NOW = new Date("2026-12-14T12:00:00Z");
const input = (over: Partial<ReserveInput> = {}): ReserveInput => ({
  workspaceId: "w1",
  userId: "u1",
  feature: "chat",
  mode: "managed",
  model: "claude-opus-5-5",
  reservedMicros: 100,
  capMicros: null,
  personCapMicros: null,
  budgetMicros: null,
  personDayMicros: 1_000,
  now: NOW,
  ...over,
});
const refusal = async (work: Promise<unknown>): Promise<AiRefusal> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof AiRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};
/** Spends `micros` in w1's month, settled. */
const spend = async (micros: number, over: Partial<ReserveInput> = {}) => {
  const id = await reserve(pool, input({ reservedMicros: micros, personDayMicros: null, ...over }));
  await settle(pool, id, { chargedMicros: micros, costMicros: micros, usage: [] }, over.now ?? NOW);
};
const told = async () =>
  (await pool.query<{ user_id: string; excerpt: string; page_id: string | null }>("SELECT user_id, excerpt, page_id FROM app.notification WHERE kind = 'ai_limit' ORDER BY user_id, created_at")).rows;
const notice = (over: Partial<Parameters<typeof noticeLimits>[1]> = {}) => noticeLimits(pool, { workspaceId: "w1", now: NOW, capMicros: 1_000, serverCapMicros: null, ...over });

beforeEach(async () => {
  await pool.query("DELETE FROM app.ai_month_total");
  await pool.query("DELETE FROM app.workspace");
  await pool.query('DELETE FROM auth."user"');
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  for (const u of ["u1", "u2", "u3", "u4"]) await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
  await pool.query(
    "INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ('w1', 'u1', 'owner', NULL), ('w1', 'u2', 'admin', NULL), ('w1', 'u3', 'member', NULL), ('w1', 'u4', 'admin', now()), ('w2', 'u1', 'member', NULL)",
  );
});

describe("positive", () => {
  it("stops a person's managed AI for the day once it would pass the daily limit, in any workspace", async () => {
    await reserve(pool, input({ reservedMicros: 600 }));
    // Another workspace counts too: the server pays for both.
    const second = await refusal(reserve(pool, input({ workspaceId: "w2", reservedMicros: 500 })));
    expect(second).toMatchObject({ status: 429, code: "day-cap" });
    expect(second.message).toContain("midnight UTC");
    expect(await reserve(pool, input({ workspaceId: "w2", reservedMicros: 400 }))).toMatch(/^\d+$/);
  });

  it("starts the day again at midnight UTC", async () => {
    await reserve(pool, input({ reservedMicros: 1_000, now: new Date("2026-12-14T23:59:59Z") }));
    await expect(reserve(pool, input({ reservedMicros: 1, now: new Date("2026-12-14T23:59:59.5Z") }))).rejects.toThrow(AiRefusal);
    expect(await reserve(pool, input({ reservedMicros: 1_000, now: new Date("2026-12-15T00:00:00Z") }))).toMatch(/^\d+$/);
  });

  it("tells the workspace's owners and admins at 80%, once, and at 100%, once", async () => {
    await spend(700);
    expect(await notice()).toBeNull();
    await spend(100);
    expect(await notice()).toBe(80);
    expect(await notice()).toBeNull();
    expect(await told()).toEqual([
      { user_id: "u1", excerpt: "80", page_id: null },
      { user_id: "u2", excerpt: "80", page_id: null },
    ]);
    await spend(200);
    expect(await notice()).toBe(100);
    expect(await notice()).toBeNull();
    expect((await told()).map((t) => `${t.user_id}:${t.excerpt}`)).toEqual(["u1:80", "u1:100", "u2:80", "u2:100"]);
  });

  it("tells them it is reached when a request is refused for the limit with nothing else running, whatever the sums say", async () => {
    expect(await notice({ refused: true })).toBe(100);
    expect((await told()).map((t) => t.excerpt)).toEqual(["100", "100"]);
  });

  it("measures managed AI against the server's limit, counting managed requests only", async () => {
    await spend(500, { mode: "anthropic-key" });
    await spend(400);
    expect(await notice({ capMicros: null, serverCapMicros: 500 })).toBe(80);
    // The admins' own limit counts both.
    expect(await notice({ capMicros: 900, serverCapMicros: 500 })).toBe(100);
  });
});

describe("negative", () => {
  it("tells nobody without a limit, or below 80%", async () => {
    await spend(10_000);
    expect(await notice({ capMicros: null, serverCapMicros: null })).toBeNull();
    expect(await notice({ capMicros: 100_000 })).toBeNull();
    expect(await told()).toEqual([]);
  });

  it("doesn't hold a workspace's own key or endpoint to the daily limit, nor a request with none", async () => {
    await reserve(pool, input({ reservedMicros: 1_000 }));
    for (const mode of ["anthropic-key", "openai-key", "endpoint"] as const) expect(await reserve(pool, input({ mode, reservedMicros: 5_000 }))).toMatch(/^\d+$/);
    expect(await reserve(pool, input({ reservedMicros: 5_000, personDayMicros: null }))).toMatch(/^\d+$/);
  });

  it("tells no one removed, and no member who isn't an owner or admin", async () => {
    await notice({ refused: true });
    expect((await told()).map((t) => t.user_id)).toEqual(["u1", "u2"]);
  });
});

describe("edge cases", () => {
  it("counts what was spent, not what running requests reserved, and a refusal while others run isn't the month's end", async () => {
    await spend(300);
    // Requests in progress hold far more than they will spend.
    await reserve(pool, input({ reservedMicros: 600, personDayMicros: null }));
    expect(await notice()).toBeNull();
    expect(await notice({ refused: true })).toBeNull();
    expect(await told()).toEqual([]);
    // Once spent, it counts; a charged request (cancelled, or crashed) is spent.
    const id = await reserve(pool, input({ reservedMicros: 500, personDayMicros: null }));
    await chargeReserved(pool, id, NOW, null);
    expect(await notice()).toBe(80);
  });

  it("sends only the 100% notice when a month jumps past both, and no 80% one after it", async () => {
    await spend(2_000);
    expect(await notice()).toBe(100);
    expect(await notice()).toBeNull();
    expect((await told()).map((t) => t.excerpt)).toEqual(["100", "100"]);
  });

  it("counts reaching exactly the limit, and a limit of nothing used up by anything", async () => {
    await spend(1_000);
    expect(await notice()).toBe(100);
    await pool.query("DELETE FROM app.ai_notice");
    expect(await notice({ capMicros: 0 })).toBe(100);
    await pool.query("DELETE FROM app.ai_notice");
    await pool.query("DELETE FROM app.ai_usage");
    expect(await notice({ capMicros: 0 })).toBeNull();
  });

  it("sends one notice when many requests cross the line together", async () => {
    await spend(900);
    const levels = await Promise.all(Array.from({ length: 8 }, () => notice()));
    expect(levels.filter((l) => l !== null)).toEqual([80]);
    expect(await told()).toHaveLength(2);
  });

  it("starts again each month, and the sweep forgets notices past thirteen months", async () => {
    await spend(900);
    expect(await notice()).toBe(80);
    const next = new Date("2027-01-02T00:00:00Z");
    await spend(900, { now: next });
    expect(await notice({ now: next })).toBe(80);
    const kept = async () => (await pool.query("SELECT to_char(month, 'YYYY-MM') AS m FROM app.ai_notice ORDER BY month")).rows.map((r) => r.m);
    // Thirteen months back from January 2028 is December 2026, still kept; in February it goes.
    await sweep(pool, new Date("2028-01-31T23:59:59Z"));
    expect(await kept()).toEqual(["2026-12", "2027-01"]);
    await sweep(pool, new Date("2028-02-01T00:00:00Z"));
    expect(await kept()).toEqual(["2027-01"]);
  });

  it("counts a reservation still open towards the day, so two requests can't both pass it", async () => {
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => reserve(pool, input({ reservedMicros: 400 }))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
  });
});
