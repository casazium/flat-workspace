import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/** Migration 0058 (decision 0186): the operator is told once when row sync stops, beside what 0050 tells of email. */
let db: TestDatabase;
const tell = (about: string) => db.pool.query("INSERT INTO meta.mail_alert (about, again_at) VALUES ($1, '2026-12-29T12:00:00Z')", [about]);
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0058"));
  await tell("near");
  await expect(tell("sync")).rejects.toThrow(/check constraint/);
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0059"))).toEqual(["0058_sync_alert"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("takes the sync alert, and still every one of email's", async () => {
    for (const about of ["sync", "sync-open", "held", "reached", "refused"]) await tell(about);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM meta.mail_alert")).rows).toEqual([{ n: 6 }]);
  });
});

describe("negative", () => {
  it("still refuses what nothing tells of", async () => {
    await expect(tell("full")).rejects.toThrow(/check constraint/);
    await expect(tell("SYNC")).rejects.toThrow(/check constraint/);
  });
});

describe("edge cases", () => {
  it("keeps what the operator was told before it", async () => {
    expect((await db.pool.query("SELECT again_at FROM meta.mail_alert WHERE about = 'near'")).rows).toEqual([{ again_at: new Date("2026-12-29T12:00:00Z") }]);
    await expect(tell("near")).rejects.toThrow(/duplicate key/);
  });
});
