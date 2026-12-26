import { migrate, newPool } from "@workspace/db";
import { growTo, STOPS } from "@workspace/db/older-database";
import { testDatabase } from "@workspace/db/testing";
import { decodeDoc, encodeDoc, jsonToYDoc, replaceBody, yDocToDoc } from "@workspace/editor";
import { generateDocument, rng } from "@workspace/editor/fixtures";
import { pruneHistory } from "@workspace/sync/history";
import { acquire, append, compact, createBody, load } from "@workspace/sync/store";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { docOf, paragraph, TestWorkspace } from "../exports/testing.ts";
import { setPlan, usageOf } from "../plans/plans.ts";
import { fileDeletable, UNUSED_KEEP_DAYS } from "./attachments.ts";
import { DiskFiles, workspaceFolder } from "./files.ts";
import { CHECKS_TO_DELETE, checkStatus, cleanRemovedFiles, COUNT_EVERY_MS, DELETE_AT_ONCE, filesNamed, idFinder, REMOVED_KEEP_DAYS, resetCounts, RESTART_AFTER_MS, startRemovedFiles, type Cleaned, type CleanOptions } from "./removed.ts";

/**
 * Cleaning up removed files (docs/design/removed-files.md; decision 0151). Pages are written, merged and versioned by
 * the page service's own store, so what is searched is what is really stored. Days pass by the clock the check is given;
 * versions are dated by the database's, so "today" is the real one and days are counted on from it.
 */

const db = await testDatabase();
const pool = db.pool;
// Many days of small transactions: none needs to outlive a crash.
pool.on("connect", (client) => void client.query("SET synchronous_commit = off"));
const DAY = 24 * 60 * 60 * 1000;
let root: string;
let files: DiskFiles;
let ws: TestWorkspace;
let start: number;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-removed-"));
  files = new DiskFiles(root);
});
beforeEach(async () => {
  ws = await TestWorkspace.create(pool, root);
  start = Date.now();
});
afterEach(async () => {
  // Each test's workspaces alone: a check looks at all of them.
  await pool.query("DELETE FROM app.workspace");
});
afterAll(async () => {
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

const image = (attachmentId: string, id = `b_${attachmentId}`) => ({ type: "image", attrs: { id, attachmentId, url: null, alt: "x" } });
const file = (attachmentId: string, id = `b_${attachmentId}`) => ({ type: "file", attrs: { id, attachmentId, name: "x", size: 1 } });
const text = (words = "hello") => paragraph("t1", words);

/** A page open in the page service: edits are appended as updates, and merged into the stored copy when told. */
class Open {
  readonly doc: Y.Doc;
  readonly pageId: string;
  readonly #epoch: number;
  constructor(pageId: string, doc: Y.Doc, epoch: number) {
    this.pageId = pageId;
    this.doc = doc;
    this.#epoch = epoch;
  }
  static async on(pageId: string, ...content: unknown[]): Promise<Open> {
    await createBody(pool, pageId, encodeDoc(jsonToYDoc(docOf(...content))));
    return Open.again(pageId);
  }
  static async again(pageId: string): Promise<Open> {
    const epoch = await acquire(pool, pageId);
    const stored = await load(pool, pageId);
    return new Open(pageId, decodeDoc(stored.snapshot, ...stored.updates), epoch);
  }
  /** The update that makes the page read as `content`. */
  change(...content: unknown[]): Uint8Array {
    const before = Y.encodeStateVector(this.doc);
    replaceBody(this.doc, docOf(...content));
    return Y.encodeStateAsUpdate(this.doc, before);
  }
  async edit(...content: unknown[]): Promise<void> {
    await this.store(this.change(...content));
  }
  store(update: Uint8Array): Promise<number> {
    return append(pool, this.pageId, this.#epoch, update, { author: "u_x", spans: [] });
  }
  async agentEdit(...content: unknown[]): Promise<void> {
    const snapshot = encodeDoc(this.doc);
    await append(pool, this.pageId, this.#epoch, this.change(...content), { author: "u_x", spans: [], before: { kind: "agent", snapshot, agent: { via: "chat", key: "c1" } } });
  }
  /** Merges the updates; a version is kept of it only when asked, as when ten minutes have passed. */
  merge(version = false): Promise<unknown> {
    return compact(pool, this.pageId, this.#epoch, () => encodeDoc(this.doc), { historyIntervalMs: version ? 0 : 10 * 60 * 1000 });
  }
}

/** A page holding a file, and the file. The page has a version of before the file, so merging soon after takes none. */
async function pageWithFile({ owner = null, trashed = false, bytes = `bytes ${Math.random()}` }: { owner?: string | null; trashed?: boolean; bytes?: string } = {}): Promise<{ page: Open; id: string }> {
  const pageId = await ws.page("P", { owner, trashed });
  const id = await ws.file(pageId, "x.png", bytes);
  const page = await Open.on(pageId, text());
  await page.merge(true);
  await page.edit(text(), image(id));
  await page.merge();
  return { page, id };
}
/** Takes the file off its page and merges that, leaving no version that shows it. */
async function removeWithoutTrace(page: Open): Promise<void> {
  await page.edit(text("gone"));
  await page.merge();
  await pool.query("DELETE FROM page_bodies.page_history WHERE page_id = $1", [page.pageId]);
  await pool.query("UPDATE page_bodies.page_body SET unkept_authors = NULL WHERE page_id = $1", [page.pageId]);
}

const at = (day: number) => new Date(start + day * DAY);
const check = (day: number, options: Partial<CleanOptions> = {}): Promise<Cleaned> => cleanRemovedFiles({ pool, now: () => at(day), ...options });
/** The daily check on each day from `from` to `to`, pruning old versions before each as the server does. */
async function days(from: number, to: number): Promise<Cleaned[]> {
  const all: Cleaned[] = [];
  for (let day = from; day <= to; day++) {
    await pruneHistory(pool, at(day));
    all.push(await check(day));
  }
  return all;
}
const rows = async (...ids: string[]) => (await pool.query("SELECT 1 FROM app.attachment WHERE id = ANY($1)", [ids])).rowCount;
const count = async (id: string) => (await pool.query<{ n: number }>("SELECT unused_days AS n FROM app.attachment WHERE id = $1", [id])).rows[0]?.n;
/** As if the check had already found the file unused on so many days, the last of them yesterday. */
async function counted(id: string, n: number): Promise<void> {
  await pool.query("UPDATE app.attachment SET unused_days = $2 WHERE id = $1", [id, n]);
  await pool.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET checked_at = $2", [ws.id, at(-1)]);
}
/** A pool whose queries `fail` may refuse, for a database that stops answering part way. */
const failing = (fail: (sql: string) => boolean): pg.Pool =>
  new Proxy(pool, {
    get(target, key) {
      if (key === "query") return (sql: string, values?: unknown[]) => (fail(sql) ? Promise.reject(new Error("connection lost")) : target.query(sql, values));
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });

/** The files a stored body shows, read as a document. */
const attached = (...updates: Uint8Array[]): string[] => [...JSON.stringify(yDocToDoc(decodeDoc(...updates)).toJSON()).matchAll(/"attachmentId":"([^"]+)"/g)].map((m) => m[1]!);
/** Everything stored becomes a day older, for tests where the page service's own clock matters too. */
async function aDayPasses(): Promise<void> {
  await pool.query("UPDATE page_bodies.page_history SET taken_at = taken_at - interval '1 day'");
  await pool.query("UPDATE app.attachment SET kept_by_taken = kept_by_taken - interval '1 day' WHERE kept_by_taken IS NOT NULL");
  await pool.query("UPDATE page_bodies.page_body SET compacted_at = compacted_at - interval '1 day'");
  await pool.query("UPDATE app.file_check SET checked_at = checked_at - interval '1 day'");
}

describe("positive", () => {
  it("deletes a file 30 days after it was first found on no page, and not a day before", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await days(0, 0); // The first check of a workspace only starts the counts.
    await days(1, REMOVED_KEEP_DAYS);
    expect(await count(id)).toBe(REMOVED_KEEP_DAYS);
    expect(await rows(id)).toBe(1);
    const [last] = await days(REMOVED_KEEP_DAYS + 1, REMOVED_KEEP_DAYS + 1);
    expect(last).toMatchObject({ workspaces: 1, deleted: 1, failed: 0 });
    expect(last!.bytes).toBeGreaterThan(0);
    expect(await rows(id)).toBe(0);
  });

  it("keeps a file while its page shows it, however long", async () => {
    const { id } = await pageWithFile();
    const all = await days(0, 40);
    expect(all.reduce((n, r) => n + r.deleted, 0)).toBe(0);
    expect(await count(id)).toBe(0);
  });

  it("keeps a file copied to another page and removed from the first", async () => {
    const { page, id } = await pageWithFile();
    await Open.on(await ws.page("Copy"), file(id));
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    expect((await check(0)).deleted).toBe(0);
    expect(await count(id)).toBe(0);
  });

  it("keeps a file on a page in the trash and on someone's Private page", async () => {
    const owner = await ws.person("Ann");
    const trash = await pageWithFile({ trashed: true });
    const mine = await pageWithFile({ owner });
    await counted(trash.id, CHECKS_TO_DELETE);
    await counted(mine.id, CHECKS_TO_DELETE);
    expect((await check(0)).deleted).toBe(0);
    expect(await rows(trash.id, mine.id)).toBe(2);
    // Seen on its page, not only saved by the last look before deleting.
    expect([await count(trash.id), await count(mine.id)]).toEqual([0, 0]);
  });

  it("keeps a file while a version shows it, and deletes it once that version has expired", async () => {
    const { page, id } = await pageWithFile();
    await page.merge(true); // A version with the file.
    await setPlan(pool, ws.id, "team");
    await page.edit(text("gone"));
    await page.merge(true);
    await counted(id, CHECKS_TO_DELETE);
    expect((await check(0)).deleted).toBe(0);
    const kept = await pool.query("SELECT kept_by_version, kept_by_taken FROM app.attachment WHERE id = $1", [id]);
    expect(kept.rows[0].kept_by_version).toBeTruthy();
    // Known to be kept, so its version isn't read again the next day.
    let reads = 0;
    const counting = failing((sql) => (sql.startsWith("SELECT snapshot") && reads++, false));
    expect((await check(1, { pool: counting })).deleted).toBe(0);
    expect(reads).toBe(0);
    await pool.query("DELETE FROM page_bodies.page_history WHERE id = $1", [kept.rows[0].kept_by_version]);
    // Another version may show it too; once none does, it goes.
    await pool.query("DELETE FROM page_bodies.page_history WHERE page_id = $1", [page.pageId]);
    expect((await check(2)).deleted).toBe(1);
  });

  it("gives the space back, and the bytes go a week after the row", async () => {
    const { page, id } = await pageWithFile({ bytes: "x".repeat(500) });
    expect(await usageOf(pool, ws.id)).toMatchObject({ storageBytes: 500, removedBytes: 0 });
    await removeWithoutTrace(page);
    await days(0, 1);
    expect(await usageOf(pool, ws.id)).toMatchObject({ storageBytes: 500, removedBytes: 500 });
    await counted(id, CHECKS_TO_DELETE);
    await check(0);
    expect(await usageOf(pool, ws.id)).toMatchObject({ storageBytes: 0, removedBytes: 0 });
    const dir = join(root, "files", workspaceFolder(ws.id));
    const onDisk = async () => (await Promise.all((await readdir(dir)).filter((p) => p !== "workspace").map((p) => readdir(join(dir, p))))).flat();
    // The sweep reads a folder's workspace from the file beside its bytes.
    await writeFile(join(dir, "workspace"), ws.id);
    const [hash] = await onDisk();
    await utimes(join(dir, hash!.slice(0, 2), hash!), new Date(0), new Date(0));
    const sweep = (day: number) => files.sweep((w, h, remove) => fileDeletable(pool, w, h, { now: at(day), remove }), DAY);
    await sweep(0);
    await sweep(UNUSED_KEEP_DAYS - 1);
    expect(await onDisk()).toEqual([hash]);
    await sweep(UNUSED_KEEP_DAYS + 1);
    expect(await onDisk()).toEqual([]);
  });

  it("counts the space of a file two uses share only once both are removed", async () => {
    const a = await pageWithFile({ bytes: "same" });
    const b = await pageWithFile({ bytes: "same" });
    await removeWithoutTrace(a.page);
    await days(0, 1);
    expect((await usageOf(pool, ws.id)).removedBytes).toBe(0);
    await removeWithoutTrace(b.page);
    await check(2);
    expect((await usageOf(pool, ws.id)).removedBytes).toBe(4);
  });

  it("runs on its timer, says what it deleted, and stops", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    const said: string[] = [];
    const job = startRemovedFiles({ pool, now: () => at(0), log: (m) => said.push(m) }, 5);
    await vi.waitFor(async () => expect(await rows(id)).toBe(0), { timeout: 5000 });
    await job.stop();
    expect(said).toEqual([
      expect.stringMatching(new RegExp(`^deleted 1 removed files, \\d+ bytes, in workspace ${ws.id}: `)),
      expect.stringMatching(/^checked 1 workspaces for removed files: 1 deleted, \d+ bytes; 0 failed$/),
    ]);
  });
});

describe("negative", () => {
  it("finds no id in bytes that only nearly hold one", () => {
    const id = `a_${"x".repeat(24)}`;
    const find = idFinder([id]);
    const found = new Set<string>();
    for (const near of ["", "a_", id.slice(1), id.slice(0, -1), id.replace("x", "y"), id.toUpperCase()]) find(Buffer.from(near), found);
    expect(found.size).toBe(0);
  });

  it("counts and deletes nothing in a workspace whose reading fails, and goes on with the others", async () => {
    const first = await pageWithFile();
    await removeWithoutTrace(first.page);
    await counted(first.id, CHECKS_TO_DELETE);
    const firstPage = first.page.pageId;
    const ws1 = ws.id;
    ws = await TestWorkspace.create(pool, root);
    const second = await pageWithFile();
    await removeWithoutTrace(second.page);
    await counted(second.id, CHECKS_TO_DELETE);
    const said: string[] = [];
    const broken = new Proxy(pool, {
      get(target, key) {
        if (key === "query") return (sql: string, values?: unknown[]) => (sql.includes("b.snapshot") && values?.[0] === firstPage ? Promise.reject(new Error("secret words")) : target.query(sql, values));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect(await check(0, { pool: broken, log: (m) => said.push(m) })).toMatchObject({ workspaces: 1, deleted: 1, failed: 1 });
    expect(await rows(first.id)).toBe(1);
    expect(await count(first.id)).toBe(CHECKS_TO_DELETE);
    expect(said).toEqual([`checking for removed files failed in workspace ${ws1}, after deleting 0: Error`, expect.stringMatching(new RegExp(`^deleted 1 removed files, .* in workspace ${ws.id}:`))]);
    // Not counted, so the next look tries it again.
    expect((await check(0)).deleted).toBe(1);
  });

  it("deletes nothing when reading the versions fails", async () => {
    const { page, id } = await pageWithFile();
    await page.edit(text("gone"));
    await page.merge();
    await pool.query("UPDATE page_bodies.page_body SET unkept_authors = NULL WHERE page_id = $1", [page.pageId]);
    await counted(id, CHECKS_TO_DELETE);
    expect(await check(0, { pool: failing((sql) => sql.startsWith("SELECT snapshot")) })).toMatchObject({ deleted: 0, failed: 1 });
    expect(await rows(id)).toBe(1);
  });

  it("says when the whole check fails, and tries again", async () => {
    const said: string[] = [];
    const job = startRemovedFiles({ pool: { connect: () => Promise.reject(new Error("no database")), query: () => Promise.reject(new Error("no database")) } as never, log: (m) => said.push(m) }, 5);
    await vi.waitFor(() => expect(said.length).toBeGreaterThan(1));
    await job.stop();
    expect(said).toContain("checking for removed files failed: no database");
  });

  it("leaves a deleted workspace as it was", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    await pool.query("UPDATE app.workspace SET deleted_at = now() WHERE id = $1", [ws.id]);
    expect(await check(0)).toEqual({ workspaces: 0, deleted: 0, bytes: 0, failed: 0, restarted: 0 });
    expect(await rows(id)).toBe(1);
  });

  it("doesn't take a page of another workspace as a use", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    const mine = ws;
    ws = await TestWorkspace.create(pool, root);
    await Open.on(await ws.page("Elsewhere"), image(id));
    expect((await check(0)).deleted).toBe(1);
    ws = mine;
    expect(await rows(id)).toBe(0);
  });
});

describe("edge cases", () => {
  it("finds an id whatever byte follows it, at every length ids have, and in a view of a larger buffer", () => {
    const short = `a_${"b".repeat(16)}`;
    const long = `${short}${"c".repeat(20)}`;
    const other = `a_a_${"d".repeat(20)}`;
    const found = new Set<string>();
    const bytes = Buffer.from(`zz${long}Q-${other}_a_`);
    idFinder([short, long, other])(new Uint8Array(bytes.buffer, bytes.byteOffset + 2, bytes.length - 2), found);
    expect(found).toEqual(new Set([short, long, other]));
    const none = new Set<string>();
    idFinder([])(bytes, none);
    expect(none.size).toBe(0);
  });

  it("starts the counts again after more than two days without a check, and not at two exactly", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, 29);
    await check(-1 + RESTART_AFTER_MS / DAY);
    expect(await count(id)).toBe(30);
    // Two months with the check off, during which it may have been put back and removed again.
    await check(60);
    expect(await count(id)).toBe(0);
    await check(61);
    expect(await count(id)).toBe(1);
  });

  it("deletes nothing on the day the counts start again, even a row it couldn't set back", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.attachment WHERE id = $1 FOR UPDATE", [id]);
      expect(await check(10)).toMatchObject({ deleted: 0, failed: 1 });
      await holder.query("ROLLBACK");
    } finally {
      holder.release();
    }
    // Nor the next day, believing the old count: the starting again is still to be done.
    expect(await check(11)).toMatchObject({ deleted: 0, failed: 0, restarted: 1 });
    expect(await count(id)).toBe(0);
    expect((await days(12, 10 + CHECKS_TO_DELETE)).reduce((n, r) => n + r.deleted, 0)).toBe(0);
    expect((await check(11 + CHECKS_TO_DELETE)).deleted).toBe(1);
  });

  it("counts a day once, however often the server starts", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, 5);
    await check(0);
    expect(await check(0)).toMatchObject({ workspaces: 0 });
    expect(await check((COUNT_EVERY_MS - 1) / DAY)).toMatchObject({ workspaces: 0 });
    expect(await count(id)).toBe(6);
    await check(1);
    expect(await count(id)).toBe(7);
  });

  it("starts from nothing when the file is back on a page: an undo, a paste elsewhere, a device back late", async () => {
    const { page, id } = await pageWithFile();
    const away = new Y.Doc();
    Y.applyUpdate(away, encodeDoc(page.doc));
    await removeWithoutTrace(page);
    await counted(id, 29);
    // A device that was offline wrote a second block with the file, and connects on the last day.
    const before = Y.encodeStateVector(away);
    replaceBody(away, docOf(text(), image(id), file(id, "again")));
    const late = Y.encodeStateAsUpdate(away, before);
    Y.applyUpdate(page.doc, late);
    await page.store(late);
    expect(JSON.stringify(yDocToDoc(page.doc).toJSON())).toContain(id);
    await days(0, 3);
    expect(await count(id)).toBe(0);
    expect(await rows(id)).toBe(1);
  });

  it("keeps a file named only in updates not merged yet, and not one only they removed", async () => {
    const pageId = await ws.page("P");
    const added = await ws.file(pageId, "a", "added");
    const removed = await ws.file(pageId, "b", "removed");
    const page = await Open.on(pageId, text());
    await page.edit(text(), image(added), image(removed));
    await page.edit(text(), image(added));
    await counted(added, CHECKS_TO_DELETE);
    await counted(removed, CHECKS_TO_DELETE);
    expect((await check(0)).deleted).toBe(1);
    expect(await rows(added)).toBe(1);
    expect(await rows(removed)).toBe(0);
  });

  it("keeps what a stored copy history hasn't taken yet names", async () => {
    const { page, id } = await pageWithFile();
    // The copy with the file is stored and owed to history; the removal is only an update.
    expect((await pool.query("SELECT unkept_authors FROM page_bodies.page_body WHERE page_id = $1", [page.pageId])).rows[0].unkept_authors).not.toBeNull();
    await page.edit(text("gone"));
    await counted(id, CHECKS_TO_DELETE);
    expect((await check(0)).deleted).toBe(0);
    expect(await count(id)).toBe(0);
  });

  it("keeps the files of a page it can't read, or whose updates don't fit it", () => {
    const id = `a_${"k".repeat(24)}`;
    const find = idFinder([id]);
    const junk = Buffer.from(`not a document ${id}`);
    const doc = encodeDoc(jsonToYDoc(docOf(text())));
    expect(filesNamed({ snapshot: junk, updates: [], unkept: false }, find)).toEqual(new Set([id]));
    expect(filesNamed({ snapshot: doc, updates: [junk], unkept: false }, find)).toEqual(new Set([id]));
    expect(filesNamed({ snapshot: doc, updates: [Buffer.from("junk")], unkept: false }, find)).toEqual(new Set());
    // An update whose earlier ones are missing: the page would read as less than it is.
    const later = jsonToYDoc(docOf(text(), image(id)));
    const before = Y.encodeStateVector(later);
    replaceBody(later, docOf(text(), image(id), paragraph("t2", id)));
    expect(filesNamed({ snapshot: doc, updates: [Y.encodeStateAsUpdate(later, before)], unkept: false }, find)).toEqual(new Set([id]));
  });

  it("sees a page saved between the reading and the deletion, whatever time the save carries", async () => {
    for (const how of ["update", "copy dated back", "version dated back", "new page"] as const) {
      const { page, id } = await pageWithFile();
      await removeWithoutTrace(page);
      await counted(id, CHECKS_TO_DELETE);
      const bytes = Buffer.from(encodeDoc(jsonToYDoc(docOf(image(id)))));
      const result = await check(0, {
        between: async (step) => {
          if (step !== "versions") return;
          if (how === "update") await page.edit(text(), image(id));
          else if (how === "copy dated back") await pool.query("UPDATE page_bodies.page_body SET snapshot = $2, compacted_at = '2001-01-01' WHERE page_id = $1", [page.pageId, bytes]);
          else if (how === "version dated back") await pool.query("INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, kind) VALUES ($1, '2001-01-01', $2, 'edits')", [page.pageId, bytes]);
          else await Open.on(await ws.page("New"), image(id));
        },
      });
      expect(result, how).toMatchObject({ deleted: 0, failed: 0 });
      expect(await rows(id), how).toBe(1);
      await pool.query("DELETE FROM app.workspace WHERE id = $1", [ws.id]);
      ws = await TestWorkspace.create(pool, root);
    }
  });

  it("sees an agent's version changed in place, before the deletion and on a later day", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await page.agentEdit(text("agent"));
    await counted(id, CHECKS_TO_DELETE);
    // Its version is brought up to date with the file in it, after it was read without.
    const during = await check(0, { between: async (step) => void (step === "versions" && (await page.agentEdit(text("agent"), image(id)))) });
    expect(during.deleted).toBe(0);
    // Taken off by a person and merged: only the agent's version shows it now.
    await page.edit(text("person"));
    await page.merge();
    await pool.query("UPDATE page_bodies.page_body SET unkept_authors = NULL WHERE page_id = $1", [page.pageId]);
    await counted(id, CHECKS_TO_DELETE);
    expect((await check(0)).deleted).toBe(0);
    // Replaced in place without the file: the version known to keep it no longer matches, so it is read again.
    await pool.query("UPDATE page_bodies.page_history SET snapshot = $2, taken_at = clock_timestamp() WHERE page_id = $1 AND kind = 'agent'", [page.pageId, Buffer.from(encodeDoc(jsonToYDoc(docOf(text()))))]);
    await pool.query("DELETE FROM page_bodies.page_history WHERE page_id = $1 AND kind <> 'agent'", [page.pageId]);
    expect((await check(1)).deleted).toBe(1);
  });

  it("sees a version already read that is replaced in place, with nothing else changed", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await pool.query("INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, kind) VALUES ($1, now() - interval '1 hour', $2, 'edits')", [page.pageId, Buffer.from(encodeDoc(jsonToYDoc(docOf(text()))))]);
    await counted(id, CHECKS_TO_DELETE);
    const swap = () => pool.query("UPDATE page_bodies.page_history SET snapshot = $2, taken_at = clock_timestamp() WHERE page_id = $1", [page.pageId, Buffer.from(encodeDoc(jsonToYDoc(docOf(image(id)))))]);
    expect((await check(0, { between: async (step) => void (step === "versions" && (await swap())) })).deleted).toBe(0);
    expect(await rows(id)).toBe(1);
  });

  it("keeps a file uploaded during the reading, or whose block isn't saved yet", async () => {
    const { page } = await pageWithFile();
    await days(0, 1);
    let late = "";
    await check(2, { between: async (step) => void (step === "read" && (late = await ws.file(page.pageId, "late", "late"))) });
    expect(await count(late)).toBe(0);
    await check(3);
    expect(await count(late)).toBe(1);
    await page.edit(text(), image(late));
    await check(4);
    expect(await count(late)).toBe(0);
  });

  it("keeps the files of an import stopped between writing its page and recording them", async () => {
    const other = await pageWithFile();
    const pageId = await ws.page("Imported");
    const id = `a_${"i".repeat(24)}`;
    await Open.on(pageId, image(id)); // The page is written; the server stops; days pass.
    await days(0, 5);
    await pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ($1, $2, $3, $4, 1, 'image/png', 'i')", [id, ws.id, pageId, "a".repeat(64)]);
    await days(6, 45);
    expect(await rows(id, other.id)).toBe(2);
  });

  it("doesn't believe counts from a restored backup: the first check after it starts them again", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    // The backup is of a day it was off the page for 30 days already; it was put back and removed since.
    await counted(id, 30);
    await check(6);
    expect(await count(id)).toBe(0);
    expect(await rows(id)).toBe(1);
  });

  it("waits for an upload or import under way in the workspace before it deletes", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    const upload = await pool.connect();
    try {
      await upload.query("BEGIN");
      await upload.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [ws.id]);
      const checking = check(0);
      const waiting = async () => (await pool.query("SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted")).rowCount;
      await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 5000 });
      expect(await rows(id)).toBe(1);
      await upload.query("COMMIT");
      expect((await checking).deleted).toBe(1);
    } finally {
      upload.release();
    }
  });

  it("lets one server check at a time", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, 5);
    let second: Cleaned | undefined;
    await check(0, { between: async (step) => void (step === "read" && (second = await check(0))) });
    expect(second).toEqual({ workspaces: 0, deleted: 0, bytes: 0, failed: 0, restarted: 0 });
    expect(await count(id)).toBe(6);
  });

  it("stops part way with nothing half done, and carries on next time", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE - 1);
    let stop = false;
    expect(await check(0, { stopped: () => stop, between: async (step) => void (step === "read" && (stop = true)) })).toMatchObject({ workspaces: 0, deleted: 0, failed: 0 });
    expect(await count(id)).toBe(CHECKS_TO_DELETE - 1);
    expect(await check(0, { stopped: () => true })).toMatchObject({ workspaces: 0 });
    expect((await check(0)).deleted).toBe(1);
  });

  it("passes over a page, a version or a file deleted while it works, and a row something else holds", async () => {
    const { page, id } = await pageWithFile();
    const other = await pageWithFile();
    await removeWithoutTrace(other.page);
    await counted(id, 3);
    await counted(other.id, 3);
    // The page is listed, then deleted before it is read, leaving its file without one.
    let listed = false;
    const meanwhile = new Proxy(pool, {
      get(target, key) {
        if (key === "query")
          return async (sql: string, values?: unknown[]) => {
            const result = await target.query(sql, values);
            if (!listed && sql.startsWith("SELECT b.page_id")) {
              listed = true;
              await target.query("DELETE FROM app.page WHERE id = $1", [page.pageId]);
            }
            return result;
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect(await check(0, { pool: meanwhile })).toMatchObject({ workspaces: 1, failed: 0 });
    expect(await count(id)).toBe(1);
    expect(await count(other.id)).toBe(4);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM app.attachment WHERE id = $1 FOR UPDATE", [other.id]);
      expect(await check(1)).toMatchObject({ workspaces: 1, failed: 0 });
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    expect(await count(other.id)).toBe(4);
  });

  it("deletes more files than it takes at once, keeping those that came back", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) SELECT 'a_' || lpad(i::text, 24, '0'), $1, $2, repeat('b', 64), 2, 'image/png', 'x' FROM generate_series(1, $3) i", [ws.id, page.pageId, DELETE_AT_ONCE]);
    await pool.query("UPDATE app.attachment SET unused_days = $1", [CHECKS_TO_DELETE]);
    await counted(id, CHECKS_TO_DELETE);
    const back = `a_${"1".padStart(24, "0")}`;
    const done = await check(0, { between: async (step) => void (step === "versions" && (await page.edit(text(), image(back)))) });
    // One of the first batch came back; the rest of it and the one file of the second go.
    expect(done).toMatchObject({ deleted: DELETE_AT_ONCE, failed: 0 });
    expect(done.bytes).toBeGreaterThan(2 * (DELETE_AT_ONCE - 1));
    expect((await pool.query("SELECT id FROM app.attachment")).rows).toEqual([{ id: back }]);
  });

  it("treats a file found to hold malware as any other", async () => {
    const pageId = await ws.page("P");
    const bad = await ws.file(pageId, "bad", "bad", { verdict: "infected" });
    await Open.on(pageId, text());
    await counted(bad, CHECKS_TO_DELETE - 2);
    expect((await check(0)).deleted).toBe(0);
    expect((await check(1)).deleted).toBe(1);
  });

  it("follows the 90 days a longer history is kept after the plan drops", async () => {
    // On Team until 90 days ago, less or more; a version from 40 days ago shows the file, which Free wouldn't keep.
    for (const [since, gone] of [[89, 0], [90, 1], [91, 1]] as const) {
      const { page, id } = await pageWithFile();
      await page.merge(true);
      await page.edit(text("gone"));
      await page.merge(true);
      await pool.query("UPDATE page_bodies.page_history SET taken_at = taken_at - interval '40 days' WHERE page_id = $1", [page.pageId]);
      await setPlan(pool, ws.id, "team", { now: at(-200) });
      await setPlan(pool, ws.id, "free", { now: at(-since) });
      await counted(id, CHECKS_TO_DELETE);
      await pruneHistory(pool, new Date());
      expect((await check(0)).deleted, `${since} days`).toBe(gone);
      await pool.query("DELETE FROM app.workspace WHERE id = $1", [ws.id]);
      ws = await TestWorkspace.create(pool, root);
    }
  });

  it("deletes nothing from an older database in the 30 days after it is upgraded", async () => {
    const old = await testDatabase(undefined, { migrated: false, max: 4 });
    try {
      await growTo(old.pool, STOPS.at(-1)!);
      await migrate(old.pool);
      const all = async () => (await old.pool.query("SELECT id FROM app.attachment ORDER BY id")).rows;
      const before = await all();
      expect(before.length).toBeGreaterThan(0);
      for (let day = 0; day <= REMOVED_KEEP_DAYS; day++) await cleanRemovedFiles({ pool: old.pool, now: () => at(day) });
      expect(await all()).toEqual(before);
      // No page there names them, so they go once the days are up.
      expect((await cleanRemovedFiles({ pool: old.pool, now: () => at(REMOVED_KEEP_DAYS + 1) })).deleted).toBeGreaterThan(0);
    } finally {
      await old.drop();
    }
  });

  it("looks for thousands of files in one pass", () => {
    const ids = Array.from({ length: 2000 }, (_, i) => `a_${String(i).padStart(24, "x")}`);
    const bytes = Buffer.alloc(20 * 1024 * 1024, `text with a_ and a_${"y".repeat(24)} in it; `);
    bytes.write(ids[1999]!, bytes.length - 30, "latin1");
    const found = new Set<string>();
    const began = performance.now();
    idFinder(ids)(bytes, found);
    expect(found).toEqual(new Set([ids[1999]]));
    // About 0.2 s when written; one search for each file would take over ten.
    expect(performance.now() - began).toBeLessThan(5000);
  });

  it("agrees with reading the document, for every block our generator makes", () => {
    const next = rng(7);
    for (let seed = 1; seed <= 40; seed++) {
      const ids = Array.from({ length: 3 }, (_, i) => `a_${String(seed * 10 + i).padStart(24, "0")}`);
      const json = generateDocument({ blocks: 20, seed }) as { content: unknown[] };
      const used = ids.filter(() => next() < 0.6);
      for (const id of used) json.content.splice(Math.floor(next() * json.content.length), 0, next() < 0.5 ? image(id) : file(id));
      const snapshot = encodeDoc(jsonToYDoc(json));
      expect(filesNamed({ snapshot, updates: [], unkept: false }, idFinder(ids)), `seed ${seed}`).toEqual(new Set(used));
    }
  });

  // A test for each, since a slow machine takes over 20 seconds for ten.
  // The counts are what each run's days come to: files did go, and some came back, or the runs would mean nothing.
  it.each([
    [1, 2, 2],
    [2, 1, 2],
    [3, 0, 0],
    [4, 2, 0],
    [5, 4, 0],
    [6, 0, 1],
    [7, 4, 0],
    [8, 1, 0],
    [9, 1, 3],
    [10, 1, 0],
  ])("never deletes a file the app would show, whatever is edited, copied, merged and restored (run %i)", async (seed, deleted, back) => {
    expect(await randomDays(seed)).toEqual({ deleted, back });
  });
});

/** A client holding a row's lock, as a deletion under way does, while `work` runs. */
async function holding(ids: readonly string[], work: () => Promise<void>): Promise<void> {
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    for (const id of ids) await holder.query("SELECT 1 FROM app.attachment WHERE id = $1 FOR UPDATE", [id]);
    await work();
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
}
/** Files of one page, due to go, with nothing showing them. */
async function dueFiles(n: number): Promise<string[]> {
  const pageId = await ws.page("Many");
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push(await ws.file(pageId, "f", `due ${i} ${Math.random()}`));
  const more = await pool.query<{ id: string }>(
    `INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name)
     SELECT 'a_' || lpad(i::text, 24, 'z'), workspace_id, page_id, content_hash, size, media_type, name FROM app.attachment, generate_series(1, $2) i WHERE id = $1 RETURNING id`,
    [ids[0], n - 3],
  );
  ids.push(...more.rows.map((r) => r.id));
  await Open.on(pageId, text());
  await pool.query("UPDATE app.attachment SET unused_days = $2 WHERE id = ANY($1)", [ids, CHECKS_TO_DELETE]);
  await pool.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, $2)", [ws.id, at(-1)]);
  return ids;
}
/** A pool whose transactions fail at the nth statement like `sql`, as when the connection drops. */
const failingAt = (sql: string, nth: number, code?: string): pg.Pool => {
  let seen = 0;
  return new Proxy(pool, {
    get(target, key) {
      if (key === "connect")
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(c, k) {
              if (k === "query") return (q: string, v?: unknown[]) => (q.includes(sql) && ++seen === nth ? Promise.reject(Object.assign(new Error("a row's words"), code === undefined ? {} : { code })) : c.query(q, v));
              const value = Reflect.get(c, k) as unknown;
              return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(c) : value;
            },
          });
        };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
};

describe("positive, how the checks are going (decision 0151)", () => {
  it("says every workspace is checked once it is, and which is behind when one isn't", async () => {
    const { id } = await pageWithFile();
    expect(await checkStatus(pool)).toEqual({ workspaces: 1, yet: 1, behind: [] });
    await check(0);
    expect(await checkStatus(pool, at(1))).toEqual({ workspaces: 1, yet: 0, behind: [] });
    expect(await checkStatus(pool, at(2.1))).toEqual({ workspaces: 1, yet: 0, behind: [{ workspaceId: ws.id, since: at(0) }] });
    await pool.query("DELETE FROM app.file_check");
    await pool.query("UPDATE app.attachment SET created_at = now() - interval '3 days' WHERE id = $1", [id]);
    expect(await checkStatus(pool)).toEqual({ workspaces: 1, yet: 0, behind: [{ workspaceId: ws.id, since: null }] });
    await pool.query("UPDATE app.workspace SET deleted_at = now()");
    expect(await checkStatus(pool)).toEqual({ workspaces: 0, yet: 0, behind: [] });
  });

  it("emails the operator when checks keep failing, once a day, and not once they work", async () => {
    await pageWithFile();
    await check(-3);
    const mails: string[] = [];
    let broken = true;
    let clock = 0;
    const flaky = failing((sql) => broken && sql.includes("b.snapshot"));
    const said: string[] = [];
    const job = startRemovedFiles({ pool: flaky, now: () => at(clock), log: (m) => said.push(m), tell: async (subject, body) => void mails.push(`${subject}: ${body}`) }, 5);
    const looks = async (n: number) => {
      const from = said.filter((m) => m.startsWith("checked")).length;
      await vi.waitFor(() => expect(said.filter((m) => m.startsWith("checked")).length).toBeGreaterThanOrEqual(from + n), { timeout: 5000 });
    };
    try {
      await looks(5);
      expect(mails).toHaveLength(1);
      expect(mails[0]).toContain(`${ws.id}: last at ${at(-3).toISOString()}`);
      clock = 1.01;
      await vi.waitFor(() => expect(mails).toHaveLength(2), { timeout: 5000 });
      broken = false;
      clock = 2.5;
      await looks(1);
      const sent = mails.length;
      clock = 3.6;
      await looks(1);
      expect(mails).toHaveLength(sent);
    } finally {
      await job.stop();
    }
  });

  it("emails at the start when a workspace checked before is behind, as on a server that never stays up", async () => {
    await pageWithFile();
    await check(-3);
    const mails: string[] = [];
    const job = startRemovedFiles({ pool, now: () => at(0), log: () => {}, tell: async (subject) => void mails.push(subject) }, 3_600_000);
    await vi.waitFor(() => expect(mails).toEqual(["checks are behind"]));
    await job.stop();
  });
});

describe("negative, how the checks are going (decision 0151)", () => {
  it("doesn't email of a new deployment's old files as it starts, or when there's nothing to check", async () => {
    const { id } = await pageWithFile();
    const mails: string[] = [];
    const start = async () => {
      const job = startRemovedFiles({ pool, now: () => at(0), log: () => {}, tell: async (subject) => void mails.push(subject) }, 3_600_000);
      await new Promise((r) => setTimeout(r, 50));
      await job.stop();
    };
    await pool.query("UPDATE app.attachment SET created_at = now() - interval '90 days' WHERE id = $1", [id]);
    await start();
    await pool.query("DELETE FROM app.attachment");
    await start();
    expect(mails).toEqual([]);
  });

  it("logs that the email failed, and tries it again at the next look", async () => {
    await pageWithFile();
    await check(-3);
    const said: string[] = [];
    let tries = 0;
    const job = startRemovedFiles({ pool: failing((sql) => sql.includes("b.snapshot")), now: () => at(0), log: (m) => said.push(m), tell: () => (tries++, Promise.reject(new Error("no mail"))) }, 5);
    await vi.waitFor(() => expect(tries).toBeGreaterThan(2), { timeout: 5000 });
    await job.stop();
    expect(said).toContain("checking for removed files failed: no mail");
  });

  it("says how many went when a later batch fails, and by Postgres's code why, never in its words", async () => {
    const ids = await dueFiles(DELETE_AT_ONCE * 2 + 50);
    const said: string[] = [];
    const broken = failingAt("DELETE FROM app.attachment WHERE", 2, "57014");
    expect(await check(0, { pool: broken, log: (m) => said.push(m) })).toMatchObject({ workspaces: 0, deleted: DELETE_AT_ONCE, failed: 1 });
    expect(await rows(...ids)).toBe(ids.length - DELETE_AT_ONCE);
    expect(said).toEqual([
      `checking for removed files failed in workspace ${ws.id}, after deleting ${DELETE_AT_ONCE}: Error 57014`,
      expect.stringMatching(new RegExp(`^deleted ${DELETE_AT_ONCE} removed files, \\d+ bytes, in workspace ${ws.id}`)),
    ]);
    // It counted but didn't get to its end, which the next day's does.
    expect((await pool.query("SELECT completed_at FROM app.file_check")).rows).toEqual([{ completed_at: null }]);
    expect((await check(1)).deleted).toBe(ids.length - DELETE_AT_ONCE);
  });
});

describe("edge cases, rows held and work cut short (decision 0151)", () => {
  it("doesn't believe an old count of a file back on a page whose row was held as it was set back", async () => {
    const { page, id } = await pageWithFile();
    await counted(id, REMOVED_KEEP_DAYS);
    await holding([id], async () => void expect(await check(0)).toMatchObject({ deleted: 0, failed: 1 }));
    // An hour later it is set back; taken off again, it has its 30 days.
    expect(await check(0.05)).toMatchObject({ failed: 0 });
    expect(await count(id)).toBe(0);
    await removeWithoutTrace(page);
    expect((await days(1, REMOVED_KEEP_DAYS)).reduce((n, r) => n + r.deleted, 0)).toBe(0);
    expect(await rows(id)).toBe(1);
  });

  it("says how many went when the server stops between two batches, and carries on", async () => {
    const ids = await dueFiles(DELETE_AT_ONCE + 10);
    const said: string[] = [];
    let gone = 0;
    // Told to stop once the first batch is gone.
    const watching = new Proxy(pool, {
      get(target, key) {
        if (key === "connect")
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(c, k) {
                if (k === "query") return async (q: string, v?: unknown[]) => (q.includes("DELETE FROM app.attachment WHERE") && gone++, c.query(q, v));
                const value = Reflect.get(c, k) as unknown;
                return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(c) : value;
              },
            });
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    expect(await check(0, { pool: watching, stopped: () => gone > 0, log: (m) => said.push(m) })).toMatchObject({ deleted: DELETE_AT_ONCE, failed: 0 });
    expect(said).toEqual([expect.stringContaining(`deleted ${DELETE_AT_ONCE} removed files`)]);
    expect((await check(1)).deleted).toBe(ids.length - DELETE_AT_ONCE);
  });

  it("deletes nothing when every count is set back while it reads the versions", async () => {
    const ids = await dueFiles(5);
    expect((await check(0, { between: async (step) => void (step === "versions" && (await resetCounts(pool))) })).deleted).toBe(0);
    expect(await rows(...ids)).toBe(5);
  });

  it("never waits for a deletion that holds files one version shows, in whichever order it took them", async () => {
    const pageId = await ws.page("P");
    const ids = [await ws.file(pageId, "a", "one"), await ws.file(pageId, "b", "two")].sort();
    const page = await Open.on(pageId, ...ids.map((id) => image(id)));
    await page.merge(true);
    await page.edit(text());
    await page.merge();
    for (const id of ids) await counted(id, CHECKS_TO_DELETE);
    for (const [day, held] of [ids[0]!, ids[1]!].entries()) {
      let done: Cleaned | null = null;
      await holding([held], async () => void (done = await check(day)));
      expect(done).toMatchObject({ workspaces: 1, deleted: 0, failed: 0 });
    }
    expect(await rows(...ids)).toBe(2);
  });

  it("checks again a workspace last checked while the clock was ahead, starting its counts again", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    await pool.query("UPDATE app.file_check SET checked_at = $1", [at(30)]);
    expect(await check(0)).toMatchObject({ workspaces: 1, deleted: 0, restarted: 1 });
    expect(await count(id)).toBe(0);
  });

  it("stops, and leaves the server running, when the connection holding its lock is lost", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, CHECKS_TO_DELETE);
    const said: string[] = [];
    const own = newPool(db.url, 3);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const lose = async (step: string) => {
        if (step !== "read") return;
        const { rowCount } = await pool.query(
          "SELECT pg_terminate_backend(l.pid) FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND l.pid <> pg_backend_pid()",
        );
        expect(rowCount).toBeGreaterThan(0);
        await new Promise((r) => setTimeout(r, 100));
      };
      expect(await check(0, { pool: own, log: (m) => said.push(m), between: lose })).toMatchObject({ workspaces: 0, deleted: 0, failed: 0 });
      expect(said).toEqual(["checking for removed files stopped: its database connection was lost"]);
      expect(await count(id)).toBe(CHECKS_TO_DELETE);
      // The same pool goes on, and so does the next check.
      expect((await check(0, { pool: own })).deleted).toBe(1);
    } finally {
      quiet.mockRestore();
      await own.end();
    }
  });

  it("counts a day once when another server counts it during the reading", async () => {
    const { page, id } = await pageWithFile();
    await removeWithoutTrace(page);
    await counted(id, 5);
    const other = async (step: string) => {
      if (step !== "read") return;
      await pool.query("UPDATE app.attachment SET unused_days = 6 WHERE id = $1", [id]);
      await pool.query("UPDATE app.file_check SET checked_at = $1", [at(0)]);
    };
    expect(await check(0, { between: other })).toMatchObject({ workspaces: 0, deleted: 0, failed: 0 });
    expect(await count(id)).toBe(6);
  });
});

/** Forty-four days of random work on three pages, with a check each day, and after each day what the app would show looked for. */
async function randomDays(seed: number): Promise<{ deleted: number; back: number }> {
  const next = rng(seed);
  const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]!;
  const pages: Open[] = [];
  for (let i = 0; i < 3; i++) pages.push(await Open.on(await ws.page(`P${i}`), text()));
  const ids: string[] = [];
  const holds = new Map<Open, string[]>(pages.map((p) => [p, []]));
  let deleted = 0;
  let back = 0;
  /** Versions don't change, so each is read as a document once. */
  const read = new Map<string, string[]>();
  const inVersion = (snapshot: Buffer): string[] => {
    const key = snapshot.toString("latin1");
    const ids = read.get(key) ?? attached(new Uint8Array(snapshot));
    read.set(key, ids);
    return ids;
  };
  for (let day = 0; day < 44; day++) {
    for (let n = Math.floor(next() * 3); n > 0; n--) {
      const page = pick(pages);
      const now = holds.get(page)!;
      const act = next();
      let to = now;
      if (ids.length < 12 && act < 0.3) {
        const id = await ws.file(page.pageId, "f", `${seed} ${ids.length}`);
        ids.push(id);
        to = [...now, id];
      } else if (act < 0.55) to = now.filter(() => next() < 0.4);
      else if (act < 0.62) {
        const shown = [...holds.values()].flat();
        if (shown.length > 0) to = [...new Set([...now, pick(shown)])];
      } else if (act < 0.75) {
        // An earlier version put back, whatever it holds.
        const versions = await pool.query<{ snapshot: Buffer }>("SELECT snapshot FROM page_bodies.page_history WHERE page_id = $1 ORDER BY taken_at", [page.pageId]);
        const held = versions.rows.map((v) => inVersion(v.snapshot)).filter((v) => v.length > 0);
        if (held.length > 0) to = pick(held);
        back += to.filter((id) => !now.includes(id)).length;
      } else await page.merge(next() < 0.5);
      if (to !== now) {
        await page.edit(text(`${day}`), ...to.map((id) => image(id)));
        holds.set(page, to);
      }
    }
    // Two days missed early on, which starts the counts again.
    if (day !== 5 && day !== 6) {
      await pruneHistory(pool);
      deleted += (await cleanRemovedFiles({ pool })).deleted;
    }
    // What the app would show: every page as stored now, and every version kept, read as documents.
    const shown = new Set<string>();
    for (const page of pages) {
      const stored = await load(pool, page.pageId);
      for (const id of attached(stored.snapshot, ...stored.updates)) shown.add(id);
    }
    const versions = await pool.query<{ snapshot: Buffer }>("SELECT h.snapshot FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id WHERE p.workspace_id = $1", [ws.id]);
    for (const v of versions.rows) for (const id of inVersion(v.snapshot)) shown.add(id);
    expect(await rows(...shown), `seed ${seed}, day ${day}`).toBe(shown.size);
    await aDayPasses();
  }
  return { deleted, back };
}
