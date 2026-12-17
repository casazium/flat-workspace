import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0030 (M6 PR 1, decisions 0077-0079): AI settings, the sealed key, usage with its reservations and the
 * server-wide running total. Shapes are checked by the database, nothing is published to devices, and rows go with
 * their workspace; a person's usage loses their name when their account goes.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const usage = (over: Record<string, unknown> = {}) => {
  const r = { workspace_id: "w1", user_id: "u1", month: "2026-12-01", feature: "inline", mode: "managed", model: "claude-opus-5-5", reserved_micros: 100, ...over };
  const payer = "payer" in over ? over["payer"] : r.mode === "managed" ? "us" : "none";
  return q("INSERT INTO app.ai_usage (workspace_id, user_id, month, feature, mode, model, reserved_micros, payer) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", [
    r.workspace_id,
    r.user_id,
    r.month,
    r.feature,
    r.mode,
    r.model,
    r.reserved_micros,
    payer,
  ]);
};

beforeAll(async () => {
  db = await testDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.ai_month_total");
  await q("DELETE FROM app.workspace");
  await q('DELETE FROM auth."user"');
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'One', 'one@example.test', true), ('u2', 'Two', 'two@example.test', true)`);
});

describe("positive", () => {
  it("keeps a workspace's settings, with a sealed key and its hint", async () => {
    await q("INSERT INTO app.ai_setting (workspace_id, mode, sealed_key, key_hint, model) VALUES ('w1', 'anthropic-key', $1, 'abcd', 'claude-haiku-5-5')", [Buffer.alloc(40)]);
    expect((await q("SELECT ai_enabled, mcp_enabled, mode, key_hint FROM app.ai_setting WHERE workspace_id = 'w1'")).rows).toEqual([{ ai_enabled: true, mcp_enabled: false, mode: "anthropic-key", key_hint: "abcd" }]);
  });

  it("records a reservation, then settles it", async () => {
    const id = (await usage()).rows[0].id;
    await q("UPDATE app.ai_usage SET state = 'settled', charged_micros = 40, cost_micros = 37, usage = '[]', settled_at = now() WHERE id = $1", [id]);
    expect((await q("SELECT state, charged_micros, cost_micros FROM app.ai_usage")).rows).toEqual([{ state: "settled", charged_micros: "40", cost_micros: "37" }]);
  });

  it("existing workspaces start with AI off; new ones have no row, which means on", async () => {
    const old = await testDatabase(undefined, { migrated: false });
    try {
      await migrate(old.pool, readMigrations().filter((m) => m.id < "0030"));
      await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
      await old.pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Kept')");
      expect(await migrate(old.pool, readMigrations().filter((m) => m.id < "0031"))).toEqual(["0030_ai"]);
      expect((await old.pool.query("SELECT workspace_id, ai_enabled FROM app.ai_setting")).rows).toEqual([{ workspace_id: "w1", ai_enabled: false }]);
      expect((await old.pool.query("SELECT id, title FROM app.page")).rows).toEqual([{ id: "p1", title: "Kept" }]);
      await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w2', 'Two')");
      expect((await old.pool.query("SELECT count(*)::int AS n FROM app.ai_setting WHERE workspace_id = 'w2'")).rows).toEqual([{ n: 0 }]);
    } finally {
      await old.drop();
    }
  }, 60_000);

  it("a person's choice about Private pages", async () => {
    await q("INSERT INTO app.ai_person_setting (user_id, workspace_id, private_allowed) VALUES ('u1', 'w1', true)");
    expect((await q("SELECT private_allowed FROM app.ai_person_setting")).rows).toEqual([{ private_allowed: true }]);
  });
});

describe("negative", () => {
  it("an own-key mode needs a key, an endpoint its address, and a key its hint", async () => {
    await expect(q("INSERT INTO app.ai_setting (workspace_id, mode) VALUES ('w1', 'openai-key')")).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_setting (workspace_id, mode) VALUES ('w1', 'endpoint')")).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_setting (workspace_id, sealed_key) VALUES ('w1', $1)", [Buffer.alloc(40)])).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_setting (workspace_id, mode) VALUES ('w1', 'somewhere')")).rejects.toThrow(/check/);
  });

  it("usage refuses unknown features and modes, months not on the 1st, and negative amounts", async () => {
    await expect(usage({ feature: "unknown" })).rejects.toThrow(/check/);
    await expect(usage({ mode: "free" })).rejects.toThrow(/check/);
    await expect(usage({ month: "2026-12-02" })).rejects.toThrow(/check/);
    await expect(usage({ reserved_micros: -1 })).rejects.toThrow(/check/);
  });

  it("a settled row has its charge and time, and a reserved row has neither", async () => {
    const id = (await usage()).rows[0].id;
    await expect(q("UPDATE app.ai_usage SET state = 'settled' WHERE id = $1", [id])).rejects.toThrow(/check/);
    await expect(q("UPDATE app.ai_usage SET charged_micros = 5 WHERE id = $1", [id])).rejects.toThrow(/check/);
  });

  it("isn't published to devices", async () => {
    const published = (await q("SELECT tablename FROM pg_publication_tables WHERE pubname = 'powersync' AND schemaname = 'app' AND tablename LIKE 'ai_%'")).rows;
    expect(published).toEqual([]);
  });
});

describe("edge cases", () => {
  it("goes with its workspace; a deleted person's usage stays without their name", async () => {
    await q("INSERT INTO app.ai_setting (workspace_id) VALUES ('w2')");
    await usage();
    await usage({ workspace_id: "w2", user_id: "u2" });
    await q("INSERT INTO app.ai_person_setting (user_id, workspace_id) VALUES ('u1', 'w1')");
    await q(`DELETE FROM auth."user" WHERE id = 'u1'`);
    expect((await q("SELECT workspace_id, user_id FROM app.ai_usage ORDER BY workspace_id")).rows).toEqual([
      { workspace_id: "w1", user_id: null },
      { workspace_id: "w2", user_id: "u2" },
    ]);
    expect((await q("SELECT count(*)::int AS n FROM app.ai_person_setting")).rows).toEqual([{ n: 0 }]);
    await q("DELETE FROM app.workspace WHERE id = 'w2'");
    expect((await q("SELECT workspace_id FROM app.ai_usage")).rows).toEqual([{ workspace_id: "w1" }]);
    expect((await q("SELECT count(*)::int AS n FROM app.ai_setting WHERE workspace_id = 'w2'")).rows).toEqual([{ n: 0 }]);
  });

  it("a reservation of nothing is allowed, for a model without a price", async () => {
    await usage({ reserved_micros: 0, mode: "endpoint", model: "llama3" });
    expect((await q("SELECT reserved_micros FROM app.ai_usage")).rows).toEqual([{ reserved_micros: "0" }]);
  });

  it("one total per month and pool, starting at nothing", async () => {
    await q("INSERT INTO app.ai_month_total (month, pool) VALUES ('2026-12-01', 'all')");
    await q("INSERT INTO app.ai_month_total (month, pool) VALUES ('2026-12-01', 'us')");
    await expect(q("INSERT INTO app.ai_month_total (month, pool) VALUES ('2026-12-01', 'all')")).rejects.toThrow(/duplicate/);
    await expect(q("INSERT INTO app.ai_month_total (month, pool) VALUES ('2026-12-01', 'customer')")).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_month_total (month) VALUES ('2027-01-01')")).rejects.toThrow(/null value in column "pool"/);
    expect((await q("SELECT micros FROM app.ai_month_total")).rows).toEqual([{ micros: "0" }, { micros: "0" }]);
  });

  it("a key hint is one to four characters, and a sealed key not empty", async () => {
    await expect(q("INSERT INTO app.ai_setting (workspace_id, sealed_key, key_hint) VALUES ('w1', $1, 'abcde')", [Buffer.alloc(40)])).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_setting (workspace_id, sealed_key, key_hint) VALUES ('w1', $1, 'a')", [Buffer.alloc(0)])).rejects.toThrow(/check/);
  });
});
