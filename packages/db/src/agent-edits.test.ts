import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0031 (M6 PR 2b, decision 0081): versions an agent made, with a note saying how it was reached, and the
 * activity list of everything else agents do. Neither reaches devices.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const version = (kind: string, note: unknown, at = "2026-12-14T10:00:00Z") =>
  q("INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, kind, note) VALUES ('p1', $1, '\\x0000', $2, $3)", [at, kind, note === null ? null : JSON.stringify(note)]);
const action = (over: Record<string, unknown> = {}) => {
  const r = { workspace_id: "w1", user_id: "u1", via: "mcp", key: "t_1", token_name: "Laptop", action: "create_page", page_id: "p1", detail: null, ...over };
  return q("INSERT INTO app.agent_action (workspace_id, user_id, via, key, token_name, action, page_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id", [
    r.workspace_id,
    r.user_id,
    r.via,
    r.key,
    r.token_name,
    r.action,
    r.page_id,
    r.detail === null ? null : JSON.stringify(r.detail),
  ]);
};

beforeAll(async () => {
  db = await testDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.workspace");
  await q('DELETE FROM auth."user"');
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'One', 'one@example.test', true)`);
  await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Page')");
  await q("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('p1', '\\x0000')");
});

describe("positive", () => {
  it("keeps an agent's version with its note, from chat or a named token", async () => {
    await version("agent", { via: "chat", key: "c_1" });
    await version("agent", { via: "mcp", key: "t_1", name: "Laptop" }, "2026-12-14T10:01:00Z");
    expect((await q("SELECT kind, note FROM page_bodies.page_history ORDER BY taken_at")).rows).toEqual([
      { kind: "agent", note: { via: "chat", key: "c_1" } },
      { kind: "agent", note: { via: "mcp", key: "t_1", name: "Laptop" } },
    ]);
  });

  it("still keeps the earlier kinds, with or without a note", async () => {
    for (const [i, kind] of ["edits", "restore", "import", "repair"].entries()) await version(kind, kind === "repair" ? { removed: 1 } : null, `2026-12-14T10:0${i}:00Z`);
    expect((await q("SELECT count(*)::int AS n FROM page_bodies.page_history")).rows).toEqual([{ n: 4 }]);
  });

  it("records what an agent did, with its time", async () => {
    await action({ action: "update_row", detail: { rows: 3 } });
    expect((await q("SELECT via, key, token_name, action, page_id, detail, at IS NOT NULL AS dated FROM app.agent_action")).rows).toEqual([
      { via: "mcp", key: "t_1", token_name: "Laptop", action: "update_row", page_id: "p1", detail: { rows: 3 }, dated: true },
    ]);
  });

  it("takes a page renamed, and still every action from before", async () => {
    await q("DELETE FROM app.agent_action");
    const all = ["create_page", "create_database", "rename_page", "move_page", "trash_page", "create_row", "update_row", "trash_row"];
    for (const name of all) await action({ action: name });
    expect((await q("SELECT count(*)::int AS n FROM app.agent_action")).rows).toEqual([{ n: all.length }]);
    await q("DELETE FROM app.agent_action");
  });

  it("finds a page's actions by an index, so deleting a page doesn't scan the table", async () => {
    const { rows } = await q("SELECT indexdef FROM pg_indexes WHERE schemaname = 'app' AND tablename = 'agent_action' AND indexdef LIKE '%(page_id)%'");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.indexdef).toMatch(/WHERE \(page_id IS NOT NULL\)/);
  });

  it("adds the kind and the table to a database from before it, keeping its versions", async () => {
    const old = await testDatabase(undefined, { migrated: false });
    try {
      await migrate(old.pool, readMigrations().filter((m) => m.id < "0031"));
      await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
      await old.pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Kept')");
      await old.pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('p1', '\\x0000')");
      await old.pool.query("INSERT INTO page_bodies.page_history (page_id, snapshot, kind, expires_at) VALUES ('p1', '\\x0000', 'import', now() + interval '1 day')");
      expect(await migrate(old.pool, readMigrations().filter((m) => m.id < "0032"))).toEqual(["0031_agent_edits"]);
      expect((await old.pool.query("SELECT kind FROM page_bodies.page_history")).rows).toEqual([{ kind: "import" }]);
      expect((await old.pool.query("SELECT count(*)::int AS n FROM app.agent_action")).rows).toEqual([{ n: 0 }]);
    } finally {
      await old.drop();
    }
  }, 60_000);
});

describe("negative", () => {
  it("refuses an agent version without a well-formed note, and kinds it doesn't know", async () => {
    for (const note of [null, { via: "chat" }, { via: "email", key: "k" }, { via: "chat", key: "" }, { via: "chat", key: "k".repeat(201) }, ["chat"]]) {
      await expect(version("agent", note), JSON.stringify(note)).rejects.toThrow(/check/);
    }
    await expect(version("robot", null)).rejects.toThrow(/check/);
  });

  it("refuses actions it doesn't know, other ways in, empty keys, and a token name on a chat", async () => {
    await expect(action({ action: "delete_workspace" })).rejects.toThrow(/check/);
    await expect(action({ via: "email" })).rejects.toThrow(/check/);
    await expect(action({ key: "" })).rejects.toThrow(/check/);
    await expect(action({ via: "chat", token_name: "Laptop" })).rejects.toThrow(/check/);
    await expect(action({ token_name: "" })).rejects.toThrow(/check/);
  });

  it("refuses detail that isn't a small object", async () => {
    await expect(action({ detail: [1] })).rejects.toThrow(/check/);
    await expect(action({ detail: { text: "x".repeat(2000) } })).rejects.toThrow(/check/);
  });

  it("isn't published to devices", async () => {
    expect((await q("SELECT tablename FROM pg_publication_tables WHERE pubname = 'powersync' AND tablename = 'agent_action'")).rows).toEqual([]);
  });
});

describe("edge cases", () => {
  it("goes with its workspace, and keeps actions once the person or the page is gone", async () => {
    await action();
    await action({ workspace_id: "w2", page_id: null, via: "chat", key: "c_1", token_name: null });
    await q("DELETE FROM app.page WHERE id = 'p1'");
    await q(`DELETE FROM auth."user" WHERE id = 'u1'`);
    expect((await q("SELECT workspace_id, user_id, page_id FROM app.agent_action ORDER BY workspace_id")).rows).toEqual([
      { workspace_id: "w1", user_id: null, page_id: null },
      { workspace_id: "w2", user_id: null, page_id: null },
    ]);
    await q("DELETE FROM app.workspace WHERE id = 'w2'");
    expect((await q("SELECT workspace_id FROM app.agent_action")).rows).toEqual([{ workspace_id: "w1" }]);
  });

  it("takes a key of 200 characters and a token name of 100, and no more", async () => {
    await action({ key: "k".repeat(200), token_name: "n".repeat(100) });
    await expect(action({ key: "k".repeat(201) })).rejects.toThrow(/check/);
    await expect(action({ token_name: "n".repeat(101) })).rejects.toThrow(/check/);
    await version("agent", { via: "chat", key: "k".repeat(200) });
  });

  it("an agent note may carry more than it needs, which the service never reads", async () => {
    await version("agent", { via: "chat", key: "c_1", extra: true });
    expect((await q("SELECT note ->> 'key' AS key FROM page_bodies.page_history")).rows).toEqual([{ key: "c_1" }]);
  });
});
