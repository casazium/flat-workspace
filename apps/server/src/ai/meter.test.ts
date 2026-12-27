import { testDatabase } from "@workspace/db/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AiRefusal, chargeReserved, KEEP_MONTHS, monthCsv, monthOf, monthSummary, PER_MINUTE, reserve, RESERVATION_MINUTES, settle, sweep, type ReserveInput } from "./meter.ts";

/**
 * Metering and caps (M6 PR 1, decision 0079) against a real Postgres: reservations hold caps before money is spent,
 * also when requests race; settling, charging and the sweep keep the month's totals right; months are UTC.
 */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const NOW = new Date("2026-12-14T12:00:00Z");
const input = (over: Partial<ReserveInput> = {}): ReserveInput => ({
  workspaceId: "w1",
  userId: "u1",
  feature: "inline",
  mode: "managed",
  model: "claude-opus-5-5",
  reservedMicros: 100,
  capMicros: 1_000,
  personCapMicros: null,
  budgetMicros: null,
  now: NOW,
  ...over,
});
const total = async (month = "2026-12-01", name = "all") => Number((await pool.query<{ micros: string }>("SELECT micros::text FROM app.ai_month_total WHERE month = $1 AND pool = $2", [month, name])).rows[0]?.micros ?? "0");
const row = async (id: string) => (await pool.query("SELECT state, reserved_micros::int AS reserved, charged_micros::int AS charged, cost_micros::int AS cost, usage FROM app.ai_usage WHERE id = $1", [id])).rows[0];
const refusal = async (work: Promise<unknown>): Promise<AiRefusal> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof AiRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};
const usage = [{ model: "claude-opus-5-5", input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }];

beforeEach(async () => {
  await pool.query("DELETE FROM app.ai_month_total");
  await pool.query("DELETE FROM app.workspace");
  await pool.query('DELETE FROM auth."user"');
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'One', 'one@example.test', true), ('u2', 'Two', 'two@example.test', true)`);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ('u1', 'Ada'), ('u2', 'Grace')");
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'u1', 'member'), ('w1', 'u2', 'member')");
});

describe("positive", () => {
  it("reserves, then settles at the real cost, and the month's total follows", async () => {
    const id = await reserve(pool, input());
    expect(await row(id)).toMatchObject({ state: "reserved", reserved: 100, charged: null });
    expect(await total()).toBe(100);
    expect(await settle(pool, id, { chargedMicros: 30, costMicros: 27, usage }, NOW)).toBe(true);
    expect(await row(id)).toMatchObject({ state: "settled", charged: 30, cost: 27, usage });
    expect(await total()).toBe(30);
  });

  it("a cancelled reply is charged its reservation", async () => {
    const id = await reserve(pool, input());
    expect(await chargeReserved(pool, id, NOW)).toBe(true);
    expect(await row(id)).toMatchObject({ state: "charged", charged: 100 });
    expect(await total()).toBe(100);
  });

  it("sums the month by person and feature, and writes a CSV", async () => {
    const a = await reserve(pool, input({ capMicros: null }));
    await settle(pool, a, { chargedMicros: 1_500_000, costMicros: 1_363_637, usage }, NOW);
    await reserve(pool, input({ userId: "u2", reservedMicros: 200, capMicros: null }));
    const summary = await monthSummary(pool, "w1", "2026-12-01");
    expect(summary).toMatchObject({ month: "2026-12-01", spentMicros: 1_500_200, reservedMicros: 200, requests: 2 });
    expect(summary.byPerson).toEqual([
      { userId: "u1", name: "Ada", spentMicros: 1_500_000, requests: 1 },
      { userId: "u2", name: "Grace", spentMicros: 200, requests: 1 },
    ]);
    expect(summary.byFeature).toEqual([{ feature: "inline", spentMicros: 1_500_200, requests: 2 }]);
    const csv = (await monthCsv(pool, "w1", "2026-12-01")).split("\n");
    expect(csv[0]).toBe("started_at,person,feature,mode,model,state,charged_usd,list_price_usd,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens");
    expect(csv[1]).toBe("2026-12-14T12:00:00.000Z,Ada,inline,managed,claude-opus-5-5,settled,1.500000,1.363637,10,5,0,0");
    expect(csv[2]).toBe("2026-12-14T12:00:00.000Z,Grace,inline,managed,claude-opus-5-5,reserved,0.000200,,,,,");
  });

  it("puts a request in the UTC month it started in", () => {
    expect(monthOf(new Date("2026-12-31T23:59:59.999Z"))).toBe("2026-12-01");
    expect(monthOf(new Date("2027-01-01T00:00:00Z"))).toBe("2027-01-01");
  });
});

describe("negative", () => {
  it("refuses past the workspace's cap, counting what is reserved", async () => {
    await reserve(pool, input({ reservedMicros: 600 }));
    const error = await refusal(reserve(pool, input({ reservedMicros: 500 })));
    expect([error.status, error.code]).toEqual([429, "cap"]);
    // Exactly up to the cap is allowed.
    await reserve(pool, input({ reservedMicros: 400 }));
    expect(await total()).toBe(1_000);
  });

  it("refuses past a person's cap, leaving others free", async () => {
    await reserve(pool, input({ personCapMicros: 150 }));
    expect((await refusal(reserve(pool, input({ personCapMicros: 150 })))).code).toBe("person-cap");
    await reserve(pool, input({ userId: "u2", personCapMicros: 150 }));
  });

  it("refuses the 31st request in a minute", async () => {
    for (let i = 0; i < PER_MINUTE; i++) await reserve(pool, input({ reservedMicros: 1, capMicros: null, now: new Date(NOW.getTime() - i * 1_000) }));
    const error = await refusal(reserve(pool, input({ reservedMicros: 1, capMicros: null })));
    expect([error.status, error.code]).toEqual([429, "rate"]);
    // A minute after the first, there is room again.
    await reserve(pool, input({ reservedMicros: 1, capMicros: null, now: new Date(NOW.getTime() + 60_001 - (PER_MINUTE - 1) * 1_000) }));
  });

  it("refuses past the server's budget for managed AI, and leaves own keys out of it", async () => {
    await reserve(pool, input({ budgetMicros: 150 }));
    const error = await refusal(reserve(pool, input({ workspaceId: "w2", budgetMicros: 150 })));
    expect([error.status, error.code]).toEqual([503, "budget"]);
    expect((await refusal(reserve(pool, input({ workspaceId: "w2", reservedMicros: 200, budgetMicros: 150 })))).code).toBe("budget");
    await reserve(pool, input({ workspaceId: "w2", mode: "anthropic-key", budgetMicros: 150 }));
    expect(await total()).toBe(100);
  });

  it("a refused reservation leaves nothing behind", async () => {
    await refusal(reserve(pool, input({ reservedMicros: 2_000 })));
    expect((await pool.query("SELECT count(*)::int AS n FROM app.ai_usage")).rows[0].n).toBe(0);
    expect(await total()).toBe(0);
  });

  it("settling or charging twice changes nothing the second time", async () => {
    const id = await reserve(pool, input());
    await settle(pool, id, { chargedMicros: 30, costMicros: 27, usage }, NOW);
    expect(await settle(pool, id, { chargedMicros: 90, costMicros: 80, usage }, NOW)).toBe(false);
    expect(await chargeReserved(pool, id, NOW)).toBe(false);
    expect(await row(id)).toMatchObject({ state: "settled", charged: 30 });
    expect(await total()).toBe(30);
  });
});

describe("edge cases", () => {
  it("requests racing for the last of the cap: only as many as fit are reserved", async () => {
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => reserve(pool, input({ userId: i % 2 === 0 ? "u1" : "u2", reservedMicros: 100 }))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(results.filter((r) => r.status === "rejected").every((r) => (r as PromiseRejectedResult).reason instanceof AiRefusal)).toBe(true);
    const spent = (await pool.query<{ s: string }>("SELECT sum(reserved_micros)::text AS s FROM app.ai_usage WHERE workspace_id = 'w1'")).rows[0]!.s;
    expect(Number(spent)).toBe(1_000);
  }, 30_000);

  it("workspaces racing for the server's budget never pass it", async () => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => reserve(pool, input({ workspaceId: i % 2 === 0 ? "w1" : "w2", userId: i % 2 === 0 ? "u1" : "u2", capMicros: null, budgetMicros: 450 }))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    expect(await total()).toBe(400);
  }, 30_000);

  it("a reservation not settled in fifteen minutes is charged in full, and a late answer doesn't change it", async () => {
    const id = await reserve(pool, input());
    expect(await sweep(pool, new Date(NOW.getTime() + RESERVATION_MINUTES * 60_000 - 1))).toEqual({ charged: 0, deleted: 0 });
    expect(await sweep(pool, new Date(NOW.getTime() + RESERVATION_MINUTES * 60_000 + 1))).toEqual({ charged: 1, deleted: 0 });
    expect(await row(id)).toMatchObject({ state: "charged", charged: 100 });
    expect(await settle(pool, id, { chargedMicros: 5, costMicros: 5, usage }, NOW)).toBe(false);
    expect(await total()).toBe(100);
  });

  it("the next reservation in the workspace charges stale ones too", async () => {
    const stale = await reserve(pool, input());
    await reserve(pool, input({ now: new Date(NOW.getTime() + (RESERVATION_MINUTES + 1) * 60_000) }));
    expect(await row(stale)).toMatchObject({ state: "charged" });
  });

  it("the month boundary starts a new month's cap", async () => {
    await reserve(pool, input({ reservedMicros: 1_000, now: new Date("2026-12-31T23:59:59Z") }));
    expect((await refusal(reserve(pool, input({ reservedMicros: 1, now: new Date("2026-12-31T23:59:59.500Z") })))).code).toBe("cap");
    await reserve(pool, input({ reservedMicros: 1_000, now: new Date("2027-01-01T00:00:00Z") }));
    expect(await total("2026-12-01")).toBe(1_000);
    expect(await total("2027-01-01")).toBe(1_000);
  });

  it("deletes usage after 13 months, and old totals with it", async () => {
    const old = new Date(NOW);
    old.setUTCMonth(old.getUTCMonth() - KEEP_MONTHS - 1);
    const id = await reserve(pool, input({ now: old }));
    await chargeReserved(pool, id, old);
    await reserve(pool, input());
    expect(await sweep(pool, NOW)).toMatchObject({ deleted: 1 });
    expect((await pool.query("SELECT count(*)::int AS n FROM app.ai_usage")).rows[0].n).toBe(1);
    expect((await pool.query("SELECT month::text, pool FROM app.ai_month_total ORDER BY month, pool")).rows).toEqual([{ month: "2026-12-01", pool: "all" }, { month: "2026-12-01", pool: "us" }]);
  });

  it("a reservation of nothing passes any cap, for a model without a price", async () => {
    await reserve(pool, input({ capMicros: 0, reservedMicros: 0, mode: "endpoint", model: "llama3" }));
  });

  it("a settlement above its reservation is recorded as it was", async () => {
    const id = await reserve(pool, input());
    await settle(pool, id, { chargedMicros: 130, costMicros: 118, usage }, NOW);
    expect(await total()).toBe(130);
  });

  it("charged usage keeps what the provider said, and an own key's settlement leaves the server's total alone", async () => {
    const charged = await reserve(pool, input());
    await chargeReserved(pool, charged, NOW, usage);
    expect((await row(charged)).usage).toEqual(usage);
    const own = await reserve(pool, input({ mode: "openai-key", model: "gpt-x" }));
    await settle(pool, own, { chargedMicros: 0, costMicros: null, usage }, NOW);
    expect(await total()).toBe(100);
  });

  it("a deleted person's rows stay in the summary without a name, and CSV cells can't be formulas", async () => {
    await pool.query("UPDATE app.profile SET name = '=HYPERLINK(1)' WHERE user_id = 'u2'");
    await reserve(pool, input({ userId: "u2" }));
    expect((await monthCsv(pool, "w1", "2026-12-01")).split("\n")[1]).toContain(",'=HYPERLINK(1),");
    await reserve(pool, input());
    await pool.query(`DELETE FROM auth."user" WHERE id = 'u1'`);
    expect((await monthSummary(pool, "w1", "2026-12-01")).byPerson).toContainEqual({ userId: null, name: null, spentMicros: 100, requests: 1 });
  });
});

describe("positive, who pays (M7 PR 3)", () => {
  it("records who pays, and counts the server's cap over that payer's requests only", async () => {
    const ours = await reserve(pool, input({ reservedMicros: 600, capMicros: null, serverCapMicros: 1_000 }));
    const billed = await reserve(pool, input({ payer: "customer", reservedMicros: 900, capMicros: null, serverCapMicros: 1_000 }));
    expect((await pool.query("SELECT id::text, payer FROM app.ai_usage ORDER BY id")).rows).toEqual([
      { id: ours, payer: "us" },
      { id: billed, payer: "customer" },
    ]);
    expect((await refusal(reserve(pool, input({ payer: "customer", reservedMicros: 101, capMicros: null, serverCapMicros: 1_000 })))).code).toBe("cap");
    expect(await reserve(pool, input({ reservedMicros: 400, capMicros: null, serverCapMicros: 1_000 }))).toMatch(/^\d+$/);
    expect([await total("2026-12-01", "all"), await total("2026-12-01", "us")]).toEqual([1_900, 1_000]);
  });
});

describe("negative, who pays", () => {
  it("refuses a payer that doesn't fit the mode, and what we pay for past the comp budget", async () => {
    await expect(reserve(pool, input({ payer: "none" }))).rejects.toThrow("a managed request can't be paid for by none");
    await expect(reserve(pool, input({ mode: "endpoint", payer: "customer" }))).rejects.toThrow("can't be paid for by customer");
    await reserve(pool, input({ reservedMicros: 300, compBudgetMicros: 500 }));
    expect((await refusal(reserve(pool, input({ reservedMicros: 300, compBudgetMicros: 500 })))).code).toBe("budget");
    expect((await refusal(reserve(pool, input({ reservedMicros: 501, compBudgetMicros: 500 })))).code).toBe("budget");
    expect(await reserve(pool, input({ payer: "customer", reservedMicros: 300, compBudgetMicros: 500 }))).toMatch(/^\d+$/);
    expect(await total("2026-12-01", "us")).toBe(300);
  });
});

describe("edge cases, who pays", () => {
  it("settles into each pool, and starts a total pruned meanwhile again from the change", async () => {
    const ours = await reserve(pool, input({ reservedMicros: 500 }));
    const billed = await reserve(pool, input({ payer: "customer", reservedMicros: 500 }));
    await settle(pool, ours, { chargedMicros: 200, costMicros: 180, usage }, NOW);
    await settle(pool, billed, { chargedMicros: 100, costMicros: 90, usage }, NOW);
    expect([await total("2026-12-01", "all"), await total("2026-12-01", "us")]).toEqual([300, 200]);
    const late = await reserve(pool, input({ reservedMicros: 50 }));
    await pool.query("DELETE FROM app.ai_month_total");
    await settle(pool, late, { chargedMicros: 80, costMicros: 70, usage }, NOW);
    expect([await total("2026-12-01", "all"), await total("2026-12-01", "us")]).toEqual([30, 30]);
    const lower = await reserve(pool, input({ reservedMicros: 500 }));
    await pool.query("DELETE FROM app.ai_month_total");
    await settle(pool, lower, { chargedMicros: 10, costMicros: 9, usage }, NOW);
    expect([await total("2026-12-01", "all"), await total("2026-12-01", "us")]).toEqual([0, 0]);
  });
});
