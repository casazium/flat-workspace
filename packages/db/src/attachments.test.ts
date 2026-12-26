import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadLinkAccess, loadPageAccess, MAX_DEPTH } from "./access.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0018's attachments (M4 PR 1; decision 0060), and the page and link access loaders the API's attachment
 * routes and the sync service share. apps/server's attachment tests cover the routes; apps/sync's access tests cover
 * the loaders against a running page server; this covers what the database and the loaders do on their own.
 */

let db: TestDatabase;
const HASH = (c: string) => c.repeat(64);
let n = 0;
const attachmentId = () => `a_${"x".repeat(15)}${++n}`;
beforeAll(async () => {
  db = await testDatabase();
  await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await db.pool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('owner', 'O', 'o@example.test', true), ('guest', 'G', 'g@example.test', true), ('gone', 'X', 'x@example.test', true)`,
  );
  await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'owner', 'owner'), ('w1', 'guest', 'guest')");
  await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ('w1', 'gone', 'member', now())");
  await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a'), ('p2', 'w1', 'b'), ('q1', 'w2', 'a')");
  await db.pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) VALUES ('p1c', 'w1', 'p1', 'a')");
});
afterAll(async () => {
  await db.drop();
});

const add = (id: string, page: string, hash: string, size: number, workspace = "w1", type = "image/png") =>
  db.pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ($1, $2, $3, $4, $5, $6, 'f.png')", [id, workspace, page, hash, size, type]);
const bytes = async (workspace: string) => Number((await db.pool.query<{ b: string }>("SELECT app.workspace_attachment_bytes($1) AS b", [workspace])).rows[0]!.b);

describe("positive", () => {
  it("counts each distinct file a workspace stores once, however many pages use it", async () => {
    const before = await bytes("w1");
    await add(attachmentId(), "p1", HASH("1"), 100);
    await add(attachmentId(), "p2", HASH("1"), 100);
    await add(attachmentId(), "p2", HASH("2"), 50);
    expect(await bytes("w1")).toBe(before + 150);
    expect(await bytes("w2")).toBe(0);
  });

  it("keeps a page's attachments once the page is deleted, without a page (decision 0159)", async () => {
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('gone', 'w1', 'z')");
    const id = attachmentId();
    await add(id, "gone", HASH("3"), 10);
    await db.pool.query("DELETE FROM app.page WHERE id = 'gone'");
    expect((await db.pool.query("SELECT page_id FROM app.attachment WHERE id = $1", [id])).rows).toEqual([{ page_id: null }]);
  });

  it("decides a member's, a guest's and a link's access to a page as packages/access does", async () => {
    expect(await loadPageAccess(db.pool, "owner", "p1c")).toBe("edit");
    await db.pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p1', 'guest', 'view')");
    expect(await loadPageAccess(db.pool, "guest", "p1c")).toBe("view");
    await db.pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ('l1', 'p1', 'w1', 'owner')");
    expect(await loadLinkAccess(db.pool, "l1", "p1c")).toEqual({ level: "view", root: "p1", maker: "owner" });
  });
});

describe("negative", () => {
  it("refuses an attachment on a page in another workspace, and moving one there", async () => {
    await expect(add(attachmentId(), "q1", HASH("4"), 1, "w1")).rejects.toThrow(/is not/);
    const id = attachmentId();
    await add(id, "p1", HASH("5"), 1);
    await expect(db.pool.query("UPDATE app.attachment SET page_id = 'q1' WHERE id = $1", [id])).rejects.toThrow(/is not/);
  });

  it("refuses malformed ids, hashes, sizes, names and types the server never makes", async () => {
    await expect(add("not-an-id", "p1", HASH("6"), 1)).rejects.toThrow(/check/);
    await expect(add(attachmentId(), "p1", "abc", 1)).rejects.toThrow(/check/);
    await expect(add(attachmentId(), "p1", HASH("A"), 1)).rejects.toThrow(/check/);
    await expect(add(attachmentId(), "p1", HASH("6"), -1)).rejects.toThrow(/check/);
    await expect(add(attachmentId(), "p1", HASH("6"), 1, "w1", "image/svg+xml")).rejects.toThrow(/check/);
    await expect(
      db.pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ($1, 'w1', 'p1', $2, 1, 'image/png', '')", [attachmentId(), HASH("7")]),
    ).rejects.toThrow(/check/);
  });

  it("gives nothing to a removed member, a stranger, a missing page or a missing link", async () => {
    expect(await loadPageAccess(db.pool, "gone", "p1")).toBe("none");
    expect(await loadPageAccess(db.pool, "nobody", "p1")).toBe("none");
    expect(await loadPageAccess(db.pool, "owner", "missing")).toBe("none");
    expect(await loadLinkAccess(db.pool, "missing", "p1")).toEqual({ level: "none", root: null, maker: null });
  });
});

describe("edge cases", () => {
  it("counts an empty file as nothing, and a workspace with no attachments as zero", async () => {
    await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w3', 'Three')");
    expect(await bytes("w3")).toBe(0);
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('r1', 'w3', 'a')");
    await add(attachmentId(), "r1", HASH("8"), 0, "w3");
    expect(await bytes("w3")).toBe(0);
  });

  it("stops at the depth limit rather than following a cycle forever", async () => {
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('c1', 'w1', 'a'), ('c2', 'w1', 'b')");
    await db.pool.query("ALTER TABLE app.page DISABLE TRIGGER USER");
    try {
      await db.pool.query("UPDATE app.page SET parent_id = 'c2' WHERE id = 'c1'");
      await db.pool.query("UPDATE app.page SET parent_id = 'c1' WHERE id = 'c2'");
    } finally {
      await db.pool.query("ALTER TABLE app.page ENABLE TRIGGER USER");
    }
    expect(MAX_DEPTH).toBe(1_000);
    expect(await loadPageAccess(db.pool, "owner", "c1")).toBe("edit");
  });

  it("lends no access through a parent in another workspace", async () => {
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('x1', 'w2', 'a')");
    await db.pool.query("ALTER TABLE app.page DISABLE TRIGGER USER");
    try {
      await db.pool.query("UPDATE app.page SET parent_id = 'p1' WHERE id = 'x1'");
    } finally {
      await db.pool.query("ALTER TABLE app.page ENABLE TRIGGER USER");
    }
    // The guest is a guest of w2 too, so only the share on p1 could give access: it doesn't reach a page in w2 that
    // claims p1 as its parent.
    await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w2', 'guest', 'guest')");
    expect(await loadPageAccess(db.pool, "guest", "x1")).toBe("none");
  });
});

/** Migration 0051: what removed files hold, and when a workspace was last checked (decision 0151). */
let w = 0;
async function files(...all: Array<[hash: string, size: number, unusedDays: number]>): Promise<string> {
  const id = `wr${++w}`;
  await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'R')", [id]);
  await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ($1, $1, 'a')", [id]);
  for (const [hash, size, days] of all) {
    const file = attachmentId();
    await add(file, id, HASH(hash), size, id);
    await db.pool.query("UPDATE app.attachment SET unused_days = $2 WHERE id = $1", [file, days]);
  }
  return id;
}
const removed = async (workspace: string) => Number((await db.pool.query<{ b: string }>("SELECT app.workspace_removed_bytes($1) AS b", [workspace])).rows[0]!.b);

describe("positive, removed files (decision 0151)", () => {
  it("adds up the files only removed uses hold, each once", async () => {
    expect(await removed(await files(["a", 10, 1], ["a", 10, 31], ["b", 5, 2], ["c", 7, 0]))).toBe(15);
  });

  it("starts a file as in use, with nothing keeping it", async () => {
    const id = attachmentId();
    await add(id, "p1", HASH("d"), 1);
    expect((await db.pool.query("SELECT unused_days, kept_by_version, kept_by_taken FROM app.attachment WHERE id = $1", [id])).rows[0]).toEqual({ unused_days: 0, kept_by_version: null, kept_by_taken: null });
  });

  it("deletes a workspace's check with it, and publishes neither the counts nor the checks", async () => {
    const id = await files();
    await db.pool.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, now())", [id]);
    await db.pool.query("DELETE FROM app.workspace WHERE id = $1", [id]);
    expect((await db.pool.query("SELECT 1 FROM app.file_check WHERE workspace_id = $1", [id])).rowCount).toBe(0);
    expect((await db.pool.query("SELECT 1 FROM pg_publication_tables WHERE tablename IN ('attachment', 'file_check')")).rowCount).toBe(0);
  });
});

describe("negative, removed files (decision 0151)", () => {
  it("refuses a count below 0, a version without its time, and a check of no workspace", async () => {
    const id = attachmentId();
    await add(id, "p1", HASH("e"), 1);
    await expect(db.pool.query("UPDATE app.attachment SET unused_days = -1 WHERE id = $1", [id])).rejects.toThrow(/check/);
    await expect(db.pool.query("UPDATE app.attachment SET kept_by_version = 'v' WHERE id = $1", [id])).rejects.toThrow(/attachment_kept_by/);
    await expect(db.pool.query("UPDATE app.attachment SET kept_by_taken = now() WHERE id = $1", [id])).rejects.toThrow(/attachment_kept_by/);
    await expect(db.pool.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ('nowhere', now())")).rejects.toThrow(/foreign key/);
  });
});

describe("edge cases, removed files (decision 0151)", () => {
  it("counts nothing for a file another use still shows, an empty one, or a workspace with none", async () => {
    expect(await removed(await files(["a", 10, 31], ["a", 10, 0]))).toBe(0);
    expect(await removed(await files(["a", 0, 31]))).toBe(0);
    expect(await removed(await files())).toBe(0);
    expect(await removed("nowhere")).toBe(0);
  });
});
