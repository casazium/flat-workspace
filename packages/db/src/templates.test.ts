import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0029 (M1b PR 4, decision 0075): the record of each template copy a person asked for. One per person and
 * request id, its shape checked by the database, kept when the copy goes, gone with its person or workspace.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const record = (over: Record<string, unknown> = {}) => {
  const r = { user_id: "u1", request_id: "request-0000000001", workspace_id: "w1", template: "meeting-notes", destination: "top", parent_id: null, page_id: "p_copy", ...over };
  return q("INSERT INTO app.template_request (user_id, request_id, workspace_id, template, destination, parent_id, page_id) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
    r.user_id,
    r.request_id,
    r.workspace_id,
    r.template,
    r.destination,
    r.parent_id,
    r.page_id,
  ]);
};

beforeAll(async () => {
  db = await testDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.template_request");
  await q("DELETE FROM app.workspace");
  await q('DELETE FROM auth."user"');
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'One', 'one@example.test', true), ('u2', 'Two', 'two@example.test', true)`);
});

describe("positive", () => {
  it("keeps a record for each person's request, in each place", async () => {
    await record();
    await record({ request_id: "request-0000000002", destination: "private" });
    await record({ request_id: "request-0000000003", destination: "page", parent_id: "p_home" });
    await record({ user_id: "u2" });
    expect((await q("SELECT user_id, request_id, destination FROM app.template_request ORDER BY user_id, request_id")).rows).toEqual([
      { user_id: "u1", request_id: "request-0000000001", destination: "top" },
      { user_id: "u1", request_id: "request-0000000002", destination: "private" },
      { user_id: "u1", request_id: "request-0000000003", destination: "page" },
      { user_id: "u2", request_id: "request-0000000001", destination: "top" },
    ]);
  });

  it("is added to a database that already holds what the version before wrote, leaving it as it was", async () => {
    const old = await testDatabase(undefined, { migrated: false });
    try {
      await migrate(old.pool, readMigrations().filter((m) => m.id < "0029"));
      await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
      await old.pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Kept')");
      expect(await migrate(old.pool, readMigrations().filter((m) => m.id < "0030"))).toEqual(["0029_templates"]);
      expect((await old.pool.query("SELECT id, title FROM app.page")).rows).toEqual([{ id: "p1", title: "Kept" }]);
      expect((await old.pool.query("SELECT count(*)::int AS n FROM app.template_request")).rows).toEqual([{ n: 0 }]);
    } finally {
      await old.drop();
    }
  });
});

describe("negative", () => {
  it("refuses a second record of one person's request", async () => {
    await record();
    await expect(record({ template: "weekly-plan" })).rejects.toMatchObject({ code: "23505" });
  });

  it("refuses records the server would never write", async () => {
    for (const over of [
      { request_id: "short" },
      { request_id: "has a space in it!!" },
      { request_id: "x".repeat(65) },
      { destination: "elsewhere" },
      { destination: "page" },
      { destination: "top", parent_id: "p_home" },
      { template: "" },
      { template: "t".repeat(65) },
    ]) {
      await expect(record(over), JSON.stringify(over)).rejects.toMatchObject({ code: "23514" });
    }
    await expect(record({ user_id: "nobody" })).rejects.toMatchObject({ code: "23503" });
    await expect(record({ workspace_id: "nowhere" })).rejects.toMatchObject({ code: "23503" });
  });
});

describe("edge cases", () => {
  it("takes request ids of 16 and 64 characters", async () => {
    await record({ request_id: "a".repeat(16) });
    await record({ request_id: "Z-_".repeat(21) + "9" });
    expect((await q("SELECT count(*)::int AS n FROM app.template_request")).rows).toEqual([{ n: 2 }]);
  });

  it("names a page that needn't exist, and keeps the record when it's gone", async () => {
    await record({ page_id: "p_never_there", destination: "page", parent_id: "p_nor_this" });
    expect((await q("SELECT page_id FROM app.template_request")).rows).toEqual([{ page_id: "p_never_there" }]);
  });

  it("goes with its person and with its workspace, and only theirs", async () => {
    await record();
    await record({ user_id: "u2" });
    await record({ user_id: "u2", request_id: "request-0000000009", workspace_id: "w2" });
    await q("DELETE FROM auth.\"user\" WHERE id = 'u1'");
    expect((await q("SELECT user_id, workspace_id FROM app.template_request ORDER BY workspace_id")).rows).toEqual([
      { user_id: "u2", workspace_id: "w1" },
      { user_id: "u2", workspace_id: "w2" },
    ]);
    await q("DELETE FROM app.workspace WHERE id = 'w1'");
    expect((await q("SELECT user_id, workspace_id FROM app.template_request")).rows).toEqual([{ user_id: "u2", workspace_id: "w2" }]);
  });
});
