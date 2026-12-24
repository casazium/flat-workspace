import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/** Migration 0050 (decision 0139): emails counted by day and kind, and when the operator was last told of each thing. */
let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0050"));
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0051"))).toEqual(["0050_mail_counts"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("starts with nothing counted and nobody told, and keeps a row for each day and kind", async () => {
    expect((await q("SELECT (SELECT count(*) FROM meta.mail_count)::int AS counts, (SELECT count(*) FROM meta.mail_alert)::int AS alerts")).rows).toEqual([{ counts: 0, alerts: 0 }]);
    for (const [day, kind] of [["2026-12-24", "code"], ["2026-12-24", "notification"], ["2026-12-25", "code"], ["2026-12-25", "other"]]) await q("INSERT INTO meta.mail_count (day, kind) VALUES ($1, $2)", [day, kind]);
    expect((await q("SELECT DISTINCT sent, refused, sent_at, refusal FROM meta.mail_count")).rows).toEqual([{ sent: 0, refused: 0, sent_at: null, refusal: null }]);
  });
});

describe("negative", () => {
  it("refuses a second row for a day and kind, unknown kinds and alerts, and counts below nothing", async () => {
    await expect(q("INSERT INTO meta.mail_count (day, kind) VALUES ('2026-12-24', 'code')")).rejects.toThrow(/duplicate key/);
    await expect(q("INSERT INTO meta.mail_count (day, kind) VALUES ('2026-12-24', 'news')")).rejects.toThrow(/check constraint/);
    await expect(q("INSERT INTO meta.mail_count (day, kind, sent) VALUES ('2026-12-26', 'code', -1)")).rejects.toThrow(/check constraint/);
    await expect(q("INSERT INTO meta.mail_count (day, kind, refused) VALUES ('2026-12-26', 'code', -1)")).rejects.toThrow(/check constraint/);
    await expect(q("INSERT INTO meta.mail_alert (about, again_at) VALUES ('full', now())")).rejects.toThrow(/check constraint/);
  });
});

describe("edge cases", () => {
  it("takes a refusal of 200 characters and not one more", async () => {
    await q("INSERT INTO meta.mail_count (day, kind, refusal) VALUES ('2026-12-27', 'code', $1)", ["x".repeat(200)]);
    await expect(q("INSERT INTO meta.mail_count (day, kind, refusal) VALUES ('2026-12-28', 'code', $1)", ["x".repeat(201)])).rejects.toThrow(/check constraint/);
  });
});
