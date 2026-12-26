import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { linkedPage } from "./access.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0055 (decision 0159): a file outlives its page, the database asks for a look at a workspace's files as pages
 * go, and a file only a deleted page had doesn't count toward storage. apps/server's shown.test.ts covers the looks.
 */
let db: TestDatabase;
let n = 0;
let w: string;
const q = async <T extends object>(sql: string, values: unknown[] = []): Promise<T[]> => (await db.pool.query<T>(sql, values)).rows;
beforeAll(async () => {
  db = await testDatabase();
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  w = `w_out${++n}`;
  await q("INSERT INTO app.workspace (id, name) VALUES ($1, 'Out')", [w]);
});
const page = async (workspace = w): Promise<string> => {
  const id = `p_out${++n}`;
  await q("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ($1, $2, 'a')", [id, workspace]);
  return id;
};
const file = async (pageId: string, { size = 10, hash = String(++n).padStart(64, "0"), workspace = w } = {}): Promise<string> => {
  const id = `a_${String(++n).padStart(20, "0")}`;
  await q("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ($1, $2, $3, $4, $5, 'image/png', 'f')", [id, workspace, pageId, hash, size]);
  return id;
};
const shown = (fileId: string, pageId: string) => q("INSERT INTO app.attachment_shown (attachment_id, page_id) VALUES ($1, $2)", [fileId, pageId]);
const asked = async (workspace = w): Promise<string | null> => (await q<{ asked: string | null }>("SELECT asked::text FROM app.file_look WHERE workspace_id = $1", [workspace]))[0]?.asked ?? null;
const forget = () => q("DELETE FROM app.file_look");
const bytes = async () => Number((await q<{ b: string }>("SELECT app.workspace_attachment_bytes($1) AS b", [w]))[0]!.b);
const removed = async () => Number((await q<{ b: string }>("SELECT app.workspace_removed_bytes($1) AS b", [w]))[0]!.b);

describe("positive", () => {
  it("leaves a file without a page when its page is deleted, still counted, and asks for a look", async () => {
    const p = await page();
    const id = await file(p);
    expect(await asked()).toBeNull();
    await q("DELETE FROM app.page WHERE id = $1", [p]);
    expect(await q("SELECT page_id, after_page, unused_days FROM app.attachment WHERE id = $1", [id])).toEqual([{ page_id: null, after_page: null, unused_days: 0 }]);
    expect(await bytes()).toBe(10);
    expect(await asked()).not.toBeNull();
  });

  it("asks for a look when a page that owns a file, or shows another page's, goes to the trash", async () => {
    const [owns, shows] = [await page(), await page()];
    const id = await file(owns);
    await q("UPDATE app.page SET trashed_at = now() WHERE id = $1", [owns]);
    const first = await asked();
    expect(first).not.toBeNull();
    await forget();
    await shown(id, shows);
    await q("UPDATE app.page SET trashed_at = now() WHERE id = $1", [shows]);
    expect(Number(await asked())).toBeGreaterThan(Number(first));
  });

  it("doesn't count a file only a deleted page had, and counts it again once shown", async () => {
    const p = await page();
    const id = await file(p, { size: 30 });
    await q("DELETE FROM app.page WHERE id = $1", [p]);
    await q("UPDATE app.attachment SET after_page = 'alone', unused_days = 2 WHERE id = $1", [id]);
    expect([await bytes(), await removed()]).toEqual([0, 0]);
    await q("UPDATE app.attachment SET after_page = 'shown' WHERE id = $1", [id]);
    expect([await bytes(), await removed()]).toEqual([30, 30]);
  });

  it("forgets where a file is shown with the page that showed it, and with the file", async () => {
    const [a, b, c] = [await page(), await page(), await page()];
    const id = await file(a);
    await shown(id, b);
    await shown(id, c);
    await q("DELETE FROM app.page WHERE id = $1", [b]);
    expect(await q("SELECT page_id FROM app.attachment_shown WHERE attachment_id = $1", [id])).toEqual([{ page_id: c }]);
    await q("DELETE FROM app.attachment WHERE id = $1", [id]);
    expect(await q("SELECT 1 FROM app.attachment_shown WHERE attachment_id = $1", [id])).toEqual([]);
  });

  it("names the page a link is to", async () => {
    const p = await page();
    await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_out', 'O', 'out@example.test', true)`);
    await q("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ('l_out', $1, $2, 'u_out')", [p, w]);
    expect(await linkedPage(db.pool, "l_out", w)).toBe(p);
    expect(await linkedPage(db.pool, "l_out", "w_other")).toBeNull();
  });
});

describe("negative", () => {
  it("refuses to say a page of another workspace shows a file", async () => {
    await q("INSERT INTO app.workspace (id, name) VALUES ($1, 'Else')", [`${w}_else`]);
    const [mine, theirs] = [await page(), await page(`${w}_else`)];
    const id = await file(mine);
    await expect(shown(id, theirs)).rejects.toThrow(/not in one workspace/);
    const ok = await page();
    await shown(id, ok);
    await expect(q("UPDATE app.attachment_shown SET page_id = $1", [theirs])).rejects.toThrow(/not in one workspace/);
  });

  it("still refuses a file on a page of another workspace, or one that isn't there", async () => {
    await expect(file(await page(), { workspace: "w_nowhere" })).rejects.toThrow(/is not/);
    await expect(file("p_nowhere")).rejects.toThrow(/is not/);
  });

  it("refuses to say what became of a file whose page is there, and words it doesn't know", async () => {
    const p = await page();
    const id = await file(p);
    await expect(q("UPDATE app.attachment SET after_page = 'alone' WHERE id = $1", [id])).rejects.toThrow(/attachment_after_page/);
    await q("DELETE FROM app.page WHERE id = $1", [p]);
    await expect(q("UPDATE app.attachment SET after_page = 'lost' WHERE id = $1", [id])).rejects.toThrow(/check/);
  });

  it("asks for nothing when a page without files goes, or one with files is renamed, restored or trashed again", async () => {
    const [plain, owns] = [await page(), await page()];
    await file(owns);
    await q("UPDATE app.page SET trashed_at = now() WHERE id = $1", [plain]);
    await q("DELETE FROM app.page WHERE id = $1", [plain]);
    await q("UPDATE app.page SET title = 'New' WHERE id = $1", [owns]);
    expect(await asked()).toBeNull();
    await q("UPDATE app.page SET trashed_at = now() WHERE id = $1", [owns]);
    await forget();
    await q("UPDATE app.page SET trashed_at = now() + interval '1 second' WHERE id = $1", [owns]);
    await q("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [owns]);
    expect(await asked()).toBeNull();
  });

  it("keeps an asking and its time together, and finds no page for a link that isn't there", async () => {
    await expect(q("INSERT INTO app.file_look (workspace_id, asked) VALUES ($1, 1)", [w])).rejects.toThrow(/file_look_due/);
    expect(await linkedPage(db.pool, "l_nowhere", w)).toBeNull();
  });
});

describe("edge cases", () => {
  it("asks for nothing when the transaction that trashed the page is undone", async () => {
    const p = await page();
    await file(p);
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [p]);
      expect((await client.query("SELECT asked FROM app.file_look WHERE workspace_id = $1", [w])).rows[0].asked).not.toBeNull();
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(await asked()).toBeNull();
  });

  it("asks once for each workspace when one statement trashes pages of several", async () => {
    await q("INSERT INTO app.workspace (id, name) VALUES ($1, 'Else')", [`${w}_else`]);
    const pages = [await page(), await page(), await page(`${w}_else`)];
    for (const p of pages) await file(p, { workspace: p === pages[2] ? `${w}_else` : w });
    await q("UPDATE app.page SET trashed_at = now() WHERE id = ANY($1)", [pages]);
    expect(await asked()).not.toBeNull();
    expect(await asked(`${w}_else`)).not.toBeNull();
  });

  it("lets a workspace be purged with its files and pages, leaving only the asking", async () => {
    const [a, b] = [await page(), await page()];
    const id = await file(a);
    await shown(id, b);
    await q("DELETE FROM app.workspace WHERE id = $1", [w]);
    expect(await q("SELECT 1 FROM app.attachment WHERE id = $1", [id])).toEqual([]);
    expect(await q("SELECT 1 FROM app.attachment_shown WHERE attachment_id = $1", [id])).toEqual([]);
  });

  it("begins at the soonest of two askings, and numbers the later one higher", async () => {
    await q("SELECT app.ask_file_look($1, now() + interval '1 minute')", [w]);
    const first = await asked();
    await q("SELECT app.ask_file_look($1)", [w]);
    const due = () => q<{ due: boolean }>("SELECT due_at <= now() AS due FROM app.file_look WHERE workspace_id = $1", [w]);
    expect(await due()).toEqual([{ due: true }]);
    await q("SELECT app.ask_file_look($1, now() + interval '1 minute')", [w]);
    expect(await due()).toEqual([{ due: true }]);
    expect(Number(await asked())).toBe(Number(first) + 2);
  });

  it("begins no sooner than ten seconds after the last look began", async () => {
    await q("INSERT INTO app.file_look (workspace_id, looked, looked_at) VALUES ($1, 1, now())", [w]);
    await q("SELECT app.ask_file_look($1)", [w]);
    expect(await q("SELECT due_at = looked_at + interval '10 seconds' AS later FROM app.file_look WHERE workspace_id = $1", [w])).toEqual([{ later: true }]);
    await q("UPDATE app.file_look SET asked = NULL, due_at = NULL, looked_at = now() - interval '1 hour' WHERE workspace_id = $1", [w]);
    await q("SELECT app.ask_file_look($1)", [w]);
    expect(await q("SELECT due_at <= now() AS due FROM app.file_look WHERE workspace_id = $1", [w])).toEqual([{ due: true }]);
  });

  it("counts bytes two files share while either counts", async () => {
    const [gone, there] = [await page(), await page()];
    const hash = "e".repeat(64);
    const lost = await file(gone, { hash });
    const kept = await file(there, { hash });
    await q("DELETE FROM app.page WHERE id = $1", [gone]);
    await q("UPDATE app.attachment SET after_page = 'alone', unused_days = 1 WHERE id = $1", [lost]);
    expect([await bytes(), await removed()]).toEqual([10, 0]);
    await q("UPDATE app.attachment SET unused_days = 1 WHERE id = $1", [kept]);
    expect([await bytes(), await removed()]).toEqual([10, 10]);
  });

  it("sends devices none of it", async () => {
    expect(await q("SELECT tablename FROM pg_publication_tables WHERE tablename IN ('attachment_shown', 'file_look')")).toEqual([]);
  });
});

describe("edge cases, many files at once", () => {
  it("asks once in a transaction for a workspace, and for each workspace in it", async () => {
    const other = `${w}_b`;
    await q("INSERT INTO app.workspace (id, name) VALUES ($1, 'B')", [other]);
    const pages = [await page(), await page(), await page(other)];
    await file(pages[0]!);
    await file(pages[1]!);
    await file(pages[2]!, { workspace: other });
    const client = await db.pool.connect();
    const stamp = async () => (await client.query<{ asked: string }>("SELECT asked::text FROM app.file_look WHERE workspace_id = $1", [w])).rows[0]?.asked;
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM app.page WHERE id = $1", [pages[0]]);
      const first = await stamp();
      await client.query("DELETE FROM app.page WHERE id = $1", [pages[1]]);
      expect(await stamp()).toBe(first);
      await client.query("DELETE FROM app.page WHERE id = $1", [pages[2]]);
      await client.query("COMMIT");
      expect(await asked(other)).not.toBeNull();
      // The next transactions on the same connection ask again, though the workspace is the last one's.
      let last = Number(first);
      for (const later of [await page(), await page()]) {
        await file(later);
        await client.query("DELETE FROM app.page WHERE id = $1", [later]);
        const now = Number(await stamp());
        expect(now).toBeGreaterThan(last);
        last = now;
      }
    } finally {
      client.release();
    }
  });

  it("asks again when the first asking was taken back with its savepoint", async () => {
    const [one, two] = [await page(), await page()];
    await file(one);
    await file(two);
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN; SAVEPOINT s");
      await client.query("DELETE FROM app.page WHERE id = $1", [one]);
      await client.query("ROLLBACK TO s");
      await client.query("DELETE FROM app.page WHERE id = $1", [two]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await asked()).not.toBeNull();
  });

  it("deletes a page with 10,000 files in about the time without asking: it was over 5 seconds, and four times that for twice as many", async () => {
    const p = await page();
    await q("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) SELECT 'a_' || lpad(i::text, 24, '0'), $1, $2, lpad(i::text, 64, '0'), 1, 'image/png', 'f' FROM generate_series(1, 10000) i", [w, p]);
    const from = performance.now();
    await q("DELETE FROM app.page WHERE id = $1", [p]);
    expect(performance.now() - from).toBeLessThan(2_500);
    expect(await asked()).not.toBeNull();
  });
});
