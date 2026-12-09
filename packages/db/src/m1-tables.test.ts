import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0012 (M2 PR 13c): M1's sessions and members dropped, after any member 0011 missed is copied to
 * app.legacy_member and app.member leaves PowerSync's publication; M1's role-less invites deleted, and a role required.
 * Each database stops before 0012 holding what a staging database could: M1 members, sessions and invites.
 */

const hash = (c: string) => c.repeat(64);
const before = (id: string) => readMigrations().filter((m) => m.id < id);

/** A database at 0011 with M1's data, one member added after 0011's copy, and a link made by 13b's command. */
async function m1Database(): Promise<TestDatabase> {
  const db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, before("0011"));
  const q = (sql: string, values: unknown[] = []) => db.pool.query(sql, values);
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  await q("INSERT INTO app.member (id, workspace_id, name) VALUES ('m_ada', 'w1', 'Ada'), ('m_bo', 'w1', 'Bo')");
  await q("INSERT INTO app.session (secret_hash, member_id, expires_at) VALUES ($1, 'm_ada', now() + interval '1 day'), ($2, 'm_bo', now() - interval '1 day')", [hash("a"), hash("b")]);
  await migrate(db.pool, before("0012"));
  await q("INSERT INTO app.member (id, workspace_id, name) VALUES ('m_late', 'w1', 'Late Lee')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_ada', '', 'ada@example.test', true)`);
  await q("UPDATE app.legacy_member SET account_id = 'u_ada' WHERE id = 'm_ada'");
  // M1's invites: live, used up, expired and revoked, one with a pending redemption. And account invites, one revoked.
  await q(
    `INSERT INTO app.invite (id, workspace_id, secret_hash, expires_at, max_uses, uses, revoked_at, role) VALUES
       ('i_m1', 'w1', $1, now() + interval '1 day', NULL, 0, NULL, NULL),
       ('i_m1_used', 'w1', $2, now() + interval '1 day', 1, 1, NULL, NULL),
       ('i_m1_old', 'w1', $3, now() - interval '1 day', NULL, 0, NULL, NULL),
       ('i_m1_revoked', 'w1', $4, now() + interval '1 day', NULL, 0, now(), NULL),
       ('i_member', 'w1', $5, now() + interval '1 day', NULL, 0, NULL, 'member'),
       ('i_guest_revoked', 'w1', $6, now() + interval '1 day', NULL, 0, now(), 'guest')`,
    [hash("1"), hash("2"), hash("3"), hash("4"), hash("5"), hash("6")],
  );
  await q("INSERT INTO app.invite_redemption (secret_hash, invite_id, expires_at) VALUES ($1, 'i_m1', now() + interval '10 minutes'), ($2, 'i_member', now() + interval '10 minutes')", [hash("7"), hash("8")]);
  return db;
}

let db: TestDatabase;
// The same, but an operator already took app.member out of the publication.
let unpublished: TestDatabase;
let fresh: TestDatabase;
let applied: string[];
beforeAll(async () => {
  [db, unpublished, fresh] = await Promise.all([m1Database(), m1Database(), testDatabase()]);
  applied = await migrate(db.pool);
  await unpublished.pool.query("ALTER PUBLICATION powersync DROP TABLE app.member");
});
afterAll(async () => {
  await Promise.all([db.drop(), unpublished.drop(), fresh.drop()]);
});

const tables = async (d: TestDatabase) => (await d.pool.query<{ t: string }>("SELECT tablename AS t FROM pg_tables WHERE schemaname = 'app' ORDER BY 1")).rows.map((r) => r.t);
const legacy = async (d: TestDatabase) => (await d.pool.query("SELECT id, name, account_id FROM app.legacy_member ORDER BY id")).rows;

describe("positive", () => {
  it("applies 0012 on a database at 0011, and drops M1's sessions and members", async () => {
    expect(applied).toEqual(readMigrations().filter((m) => m.id >= "0012").map((m) => m.id));
    expect(applied[0]).toBe("0012_drop_m1_tables");
    const left = await tables(db);
    expect(left).not.toContain("member");
    expect(left).not.toContain("session");
    expect(left).toContain("legacy_member");
  });

  it("keeps every M1 member's name, copying one 0011 missed, and leaves an existing link alone", async () => {
    expect(await legacy(db)).toEqual([
      { id: "m_ada", name: "Ada", account_id: "u_ada" },
      { id: "m_bo", name: "Bo", account_id: null },
      { id: "m_late", name: "Late Lee", account_id: null },
    ]);
  });

  it("keeps account invites, revoked or not, and their redemptions", async () => {
    expect((await db.pool.query("SELECT id, role FROM app.invite ORDER BY id")).rows).toEqual([
      { id: "i_guest_revoked", role: "guest" },
      { id: "i_member", role: "member" },
    ]);
    expect((await db.pool.query("SELECT invite_id FROM app.invite_redemption")).rows).toEqual([{ invite_id: "i_member" }]);
  });
});

describe("negative", () => {
  it("refuses an invite without a role from now on", async () => {
    await expect(db.pool.query("INSERT INTO app.invite (id, workspace_id, secret_hash, expires_at) VALUES ('i_new', 'w1', $1, now() + interval '1 day')", [hash("c")])).rejects.toThrow(/null value in column "role"/);
    await expect(db.pool.query("UPDATE app.invite SET role = NULL WHERE id = 'i_member'")).rejects.toThrow(/null value in column "role"/);
  });

  it("deletes every M1 invite, live, used up, expired or revoked, with its pending redemption", async () => {
    expect((await db.pool.query("SELECT count(*)::int AS n FROM app.invite WHERE id LIKE 'i_m1%'")).rows[0].n).toBe(0);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM app.invite_redemption WHERE secret_hash = $1", [hash("7")])).rows[0].n).toBe(0);
  });

  it("leaves nothing of M1's tables to read or publish", async () => {
    await expect(db.pool.query("SELECT 1 FROM app.member")).rejects.toThrow(/does not exist/);
    await expect(db.pool.query("SELECT 1 FROM app.session")).rejects.toThrow(/does not exist/);
    const published = await db.pool.query<{ t: string }>("SELECT tablename AS t FROM pg_publication_tables WHERE pubname = 'powersync' ORDER BY 1");
    expect(published.rows.map((r) => r.t)).not.toContain("member");
    expect(published.rows.map((r) => r.t)).toContain("legacy_member");
  });
});

describe("edge cases", () => {
  it("applies when app.member was already out of the publication", async () => {
    expect(await migrate(unpublished.pool)).toEqual(applied);
    expect(await tables(unpublished)).toEqual(await tables(db));
    expect(await legacy(unpublished)).toEqual(await legacy(db));
  });

  it("is not applied twice, and a fresh database has the same tables", async () => {
    expect(await migrate(db.pool)).toEqual([]);
    expect(await tables(fresh)).toEqual(await tables(db));
  });
});
