import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0037, managed AI on the invoice (M7 PR 3; decision 0090), run over a database that already has usage and
 * totals from before it: who paid for each earlier request, this month's comp total, and the ledger's rules.
 */
let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);

beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0037"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  const use = (ws: string, month: string, mode: string, state: string, micros: number) =>
    q(
      `INSERT INTO app.ai_usage (workspace_id, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at)
         VALUES ($1, $2, 'inline', $3, 'claude-opus-5-5', $4, $5, $6, $7)`,
      [ws, month, mode, state, micros, state === "reserved" ? null : micros - 1, state === "reserved" ? null : new Date()],
    );
  await use("w1", "2026-11-01", "managed", "settled", 1_000);
  await use("w1", "2026-12-01", "managed", "settled", 2_000);
  await use("w1", "2026-12-01", "managed", "reserved", 500);
  await use("w2", "2026-12-01", "endpoint", "settled", 7_000);
  await q("INSERT INTO app.ai_month_total (month, micros) VALUES ('2026-11-01', 999), ('2026-12-01', 2_499)");
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0038"))).toEqual(["0037_ai_billed"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("marks every earlier managed request as ours and every own-key one as nobody's", async () => {
    expect((await q("SELECT workspace_id, mode, payer FROM app.ai_usage ORDER BY id")).rows).toEqual([
      { workspace_id: "w1", mode: "managed", payer: "us" },
      { workspace_id: "w1", mode: "managed", payer: "us" },
      { workspace_id: "w1", mode: "managed", payer: "us" },
      { workspace_id: "w2", mode: "endpoint", payer: "none" },
    ]);
  });

  it("keeps the totals as the 'all' pool, and fills in what we paid for, reservations included", async () => {
    expect((await q("SELECT to_char(month, 'YYYY-MM') AS month, pool, micros::int FROM app.ai_month_total ORDER BY month, pool")).rows).toEqual([
      { month: "2026-11", pool: "all", micros: 999 },
      { month: "2026-11", pool: "us", micros: 999 },
      { month: "2026-12", pool: "all", micros: 2_499 },
      { month: "2026-12", pool: "us", micros: 2_499 },
    ]);
  });

  it("takes a ledger row for an invoice, and requests pointing at it", async () => {
    const { rows } = await q("INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents, invoice_id) VALUES ('w1', 'cus_1', '2026-11-01', 'renewal', 999, 0, 'in_1') RETURNING id");
    await q("UPDATE app.ai_usage SET billed_id = $1 WHERE month = '2026-11-01'", [rows[0].id]);
    await q("UPDATE app.ai_billed SET item_id = 'ii_1', billed_at = now() WHERE id = $1", [rows[0].id]);
    expect((await q("SELECT count(*)::int AS n FROM app.ai_usage WHERE billed_id IS NOT NULL")).rows[0].n).toBe(1);
  });
});

describe("negative", () => {
  it("refuses a managed request nobody pays for, an own-key one billed, and one without a payer", async () => {
    const insert = (mode: string, payer: string | null) =>
      q("INSERT INTO app.ai_usage (workspace_id, month, feature, mode, model, reserved_micros, payer) VALUES ('w1', '2026-12-01', 'inline', $1, 'm', 1, $2)", [mode, payer]);
    await expect(insert("managed", "none")).rejects.toThrow(/ai_usage_payer/);
    await expect(insert("anthropic-key", "customer")).rejects.toThrow(/ai_usage_payer/);
    await expect(insert("managed", null)).rejects.toThrow(/null value in column "payer"/);
    await expect(insert("managed", "partner")).rejects.toThrow(/check/);
  });

  it("refuses ledger rows that don't add up: a waived row with an invoice, a billed one without its time, bad ids, two for one month and invoice", async () => {
    const row = (over: string, values: string) => q(`INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents${over}) VALUES ('w2', 'cus_2', '2026-12-01', ${values})`);
    await expect(row(", invoice_id", "'waived', 1, 0, 'in_2'")).rejects.toThrow(/check/);
    await expect(row("", "'renewal', 1, 0")).rejects.toThrow(/check/);
    await expect(row(", invoice_id, item_id", "'renewal', 1, 0, 'in_2', 'ii_2'")).rejects.toThrow(/check/);
    await expect(row(", invoice_id, finalized_at", "'renewal', 1, 0, 'in_2', now()")).rejects.toThrow(/check/);
    await expect(row(", invoice_id", "'renewal', -1, 0, 'in_2'")).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents, invoice_id) VALUES ('w2', 'acct_2', '2026-12-01', 'final', 1, 0, 'in_2')")).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents, invoice_id) VALUES ('w2', 'cus_2', '2026-12-15', 'final', 1, 0, 'in_2')")).rejects.toThrow(/check/);
    await row(", invoice_id", "'final', 1, 0, 'in_3'");
    await expect(row(", invoice_id", "'final', 1, 0, 'in_3'")).rejects.toThrow(/duplicate/);
  });
});

describe("edge cases", () => {
  it("allows any number of waived rows for a month, without an invoice", async () => {
    for (let i = 0; i < 2; i++) await q("INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents) VALUES ('w2', 'cus_2', '2026-10-01', 'waived', 10, 0)");
    expect((await q("SELECT count(*)::int AS n FROM app.ai_billed WHERE kind = 'waived'")).rows[0].n).toBe(2);
  });

  it("frees a ledger row's requests when it is given back, and keeps the row when its workspace is deleted", async () => {
    const { rows } = await q("INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents, invoice_id) VALUES ('w1', 'cus_1', '2026-12-01', 'renewal', 1, 0, 'in_9') RETURNING id");
    await q("UPDATE app.ai_usage SET billed_id = $1 WHERE month = '2026-12-01' AND workspace_id = 'w1'", [rows[0].id]);
    await q("DELETE FROM app.ai_billed WHERE id = $1", [rows[0].id]);
    expect((await q("SELECT count(*)::int AS n FROM app.ai_usage WHERE month = '2026-12-01' AND workspace_id = 'w1' AND billed_id IS NULL")).rows[0].n).toBe(2);
    await q("DELETE FROM app.workspace WHERE id = 'w1'");
    expect((await q("SELECT DISTINCT workspace_id, customer_id FROM app.ai_billed WHERE customer_id = 'cus_1'")).rows).toEqual([{ workspace_id: null, customer_id: "cus_1" }]);
  });
});
