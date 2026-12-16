import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { testDatabase } from "@workspace/db/testing";
import { history, pageRow } from "./harness.ts";
import { pruneHistory } from "./history.ts";
import { acquire, append, compact, createBody, databaseUrl, DEFAULT_DATABASE_URL, Fenced, load, logLength, migrate, newPool, PageNotFound, recordRepair } from "./store.ts";
import { edit, page, paragraph } from "./testkit.ts";

const db = await testDatabase();
const pool = db.pool;
beforeAll(async () => {
  // Twice, concurrently: migration must be idempotent and safe to race.
  await Promise.all([migrate(pool), migrate(pool)]);
});
afterAll(() => db.drop());

const pid = () => `page-${randomUUID()}`;

/** A new page holding a 5-block document, held by the caller at the returned epoch. */
async function newPage() {
  const id = pid();
  const doc = page(5);
  await pageRow(pool, id);
  await createBody(pool, id, Y.encodeStateAsUpdate(doc));
  const epoch = await acquire(pool, id);
  return { id, doc, epoch };
}

/** Rebuild a document from what's stored. */
async function stored(id: string): Promise<Y.Doc> {
  const { snapshot, updates } = await load(pool, id);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, snapshot);
  for (const u of updates) Y.applyUpdate(doc, u);
  return doc;
}

const text = (doc: Y.Doc) => doc.getXmlFragment("body").toString();

describe("page body store", () => {
  describe("positive", () => {
    it("creates, appends, loads and compacts, keeping every edit", async () => {
      const { id, doc, epoch } = await newPage();
      for (let i = 0; i < 5; i++) await append(pool, id, epoch, edit(doc, (body) => body.insert(0, [paragraph(`e${i}`)])));
      expect(await logLength(pool, id)).toBe(5);
      expect(text(await stored(id))).toBe(text(doc));
      const result = await compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc));
      expect(result).toMatchObject({ rowsMerged: 5, historyTaken: true });
      expect(await logLength(pool, id)).toBe(0);
      expect(text(await stored(id))).toBe(text(doc));
    });

    it("keeps history at most once per interval, and prunes it when it is older than the plan keeps", async () => {
      const { id, doc, epoch } = await newPage();
      await compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc));
      await compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc));
      expect(await history(pool, id)).toHaveLength(1);
      const later = await compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc), { historyIntervalMs: 0 });
      expect(later.historyTaken).toBe(true);
      expect(await history(pool, id)).toHaveLength(2);
      // The first, as if kept eight days ago: Free, the plan of a workspace without one, keeps seven.
      await pool.query("UPDATE page_bodies.page_history SET taken_at = taken_at - interval '8 days' WHERE page_id = $1 AND taken_at = (SELECT min(taken_at) FROM page_bodies.page_history WHERE page_id = $1)", [id]);
      expect(await pruneHistory(pool)).toBeGreaterThanOrEqual(1);
      const left = await history(pool, id);
      expect(left).toHaveLength(1);
      expect(left[0]!.taken_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
    });

    it("keeps a repaired page's original in history, with what the repair did", async () => {
      const { id, doc } = await newPage();
      await recordRepair(pool, id, Y.encodeStateAsUpdate(doc), { removed: ["b1"], renamed: { a: "a-2" } });
      const [entry] = await history(pool, id);
      expect(entry).toMatchObject({ kind: "repair", note: { removed: ["b1"], renamed: { a: "a-2" } } });
      const original = new Y.Doc();
      Y.applyUpdate(original, entry!.snapshot);
      expect(text(original)).toBe(text(doc));
    });
  });

  describe("negative", () => {
    it("reports a page with no body as not found, rather than as an empty page", async () => {
      const id = pid();
      await expect(load(pool, id)).rejects.toThrow(PageNotFound);
      await expect(acquire(pool, id)).rejects.toThrow(PageNotFound);
      await expect(append(pool, id, 1, new Uint8Array([1]))).rejects.toThrow(PageNotFound);
      await expect(compact(pool, id, 1, () => new Uint8Array([0, 0]))).rejects.toThrow(PageNotFound);
    });

    it("fences a stale holder: its appends and compactions fail once another process loads the page", async () => {
      const { id, doc, epoch } = await newPage();
      const newer = await acquire(pool, id);
      expect(newer).toBe(epoch + 1);
      await expect(append(pool, id, epoch, edit(doc, (b) => b.insert(0, [paragraph("stale")])))).rejects.toThrow(Fenced);
      await expect(compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc))).rejects.toThrow(Fenced);
      expect(await logLength(pool, id)).toBe(0);
      await expect(append(pool, id, newer, edit(doc, (b) => b.insert(0, [paragraph("fresh")])))).resolves.toBeGreaterThan(0);
    });

    it("refuses blank page ids, empty updates and a second body for one page", async () => {
      await expect(createBody(pool, " ", new Uint8Array([0, 0]))).rejects.toThrow(RangeError);
      await expect(load(pool, "")).rejects.toThrow(RangeError);
      const { id, epoch } = await newPage();
      await expect(append(pool, id, epoch, new Uint8Array())).rejects.toThrow(RangeError);
      await pageRow(pool, id);
      expect(await createBody(pool, id, new Uint8Array([0, 0]))).toBe(false);
    });

    it("rolls back a compaction whose snapshot can't be produced, leaving the log intact", async () => {
      const { id, doc, epoch } = await newPage();
      await append(pool, id, epoch, edit(doc, (b) => b.insert(0, [paragraph("kept")])));
      await expect(
        compact(pool, id, epoch, () => {
          throw new Error("encode failed");
        }),
      ).rejects.toThrow("encode failed");
      expect(await logLength(pool, id)).toBe(1);
      expect(text(await stored(id))).toBe(text(doc));
    });
  });

  describe("edge cases", () => {
    it("loads a page that has only a snapshot, and one whose snapshot is the empty page plus log rows", async () => {
      const { id, doc } = await newPage();
      expect(text(await stored(id))).toBe(text(doc));
      const empty = new Y.Doc();
      const id2 = pid();
      await pageRow(pool, id2);
      await createBody(pool, id2, Y.encodeStateAsUpdate(empty));
      const epoch2 = await acquire(pool, id2);
      await append(pool, id2, epoch2, edit(empty, (b) => b.insert(0, [paragraph("only-in-log")])));
      expect(text(await stored(id2))).toContain("only-in-log");
    });

    it("never loses an append that is still in flight when compaction starts", async () => {
      const { id, doc, epoch } = await newPage();
      const late = edit(doc, (b) => b.insert(0, [paragraph("late")]));
      // Hold an append's transaction open (it has FOR SHARE on the row and an uncommitted row).
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT holder_epoch FROM page_bodies.page_body WHERE page_id = $1 FOR SHARE", [id]);
      await holder.query("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2)", [id, late]);
      let compacted = false;
      const compaction = compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc)).then((r) => {
        compacted = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(compacted).toBe(false); // it waits for the append
      await holder.query("COMMIT");
      holder.release();
      expect((await compaction).rowsMerged).toBe(1);
      expect(text(await stored(id))).toContain("late");
    });

    it("keeps a row whose seq commits after a higher seq, and compaction waits for it", async () => {
      const { id, doc, epoch } = await newPage();
      // A low seq is reserved in a transaction that commits after a higher seq. Even without the epoch's
      // FOR SHARE, the foreign key on page_update takes KEY SHARE on the page row, so compaction's FOR UPDATE
      // waits for the slow insert: it can't run between the two commits.
      const slow = await pool.connect();
      await slow.query("BEGIN");
      const early = edit(doc, (b) => b.insert(0, [paragraph("early-seq")]));
      const low = await slow.query<{ seq: string }>("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2) RETURNING seq", [id, early]);
      const high = await append(pool, id, epoch, edit(doc, (b) => b.insert(0, [paragraph("later-seq")])));
      expect(high).toBeGreaterThan(Number(low.rows[0]!.seq));
      let compacted = false;
      const compaction = compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc)).then((r) => {
        compacted = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(compacted).toBe(false);
      await slow.query("COMMIT");
      slow.release();
      expect((await compaction).rowsMerged).toBe(2);
      const back = await stored(id);
      expect(text(back)).toContain("early-seq");
      expect(text(back)).toContain("later-seq");
    });

    it("replays log rows the snapshot already contains without duplicating content", async () => {
      const { id, doc, epoch } = await newPage();
      const u = edit(doc, (b) => b.insert(0, [paragraph("dup-safe")]));
      await append(pool, id, epoch, u);
      // Simulate a snapshot written that already contains the row (as after a crash between steps).
      await pool.query("UPDATE page_bodies.page_body SET snapshot = $2 WHERE page_id = $1", [id, Y.encodeStateAsUpdate(doc)]);
      const back = await stored(id);
      expect(text(back)).toBe(text(doc));
      expect(text(back).split("dup-safe").length).toBe(2);
    });

    it("serializes two concurrent compactions, and a load during compaction sees a consistent page", async () => {
      const { id, doc, epoch } = await newPage();
      for (let i = 0; i < 20; i++) await append(pool, id, epoch, edit(doc, (b) => b.insert(0, [paragraph(`c${i}`)])));
      const [a, b, loaded] = await Promise.all([
        compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc)),
        compact(pool, id, epoch, () => Y.encodeStateAsUpdate(doc)),
        stored(id),
      ]);
      expect(a.rowsMerged + b.rowsMerged).toBe(20);
      expect(text(loaded)).toBe(text(doc));
      expect(text(await stored(id))).toBe(text(doc));
    });

    it("makes a new holder wait for the old holder's in-flight append, then see it", async () => {
      const { id, doc, epoch } = await newPage();
      const holder = await pool.connect();
      await holder.query("BEGIN");
      await holder.query("SELECT holder_epoch FROM page_bodies.page_body WHERE page_id = $1 FOR SHARE", [id]);
      await holder.query("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2)", [id, edit(doc, (b) => b.insert(0, [paragraph("in-flight")]))]);
      let acquired = false;
      const takeover = acquire(pool, id).then((e) => {
        acquired = true;
        return e;
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(acquired).toBe(false);
      await holder.query("COMMIT");
      holder.release();
      expect(await takeover).toBe(epoch + 1);
      expect(text(await stored(id))).toContain("in-flight");
    });

    it("recovers after its database connections are killed", async () => {
      const { id, doc, epoch } = await newPage();
      const own = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const killer = newPool(databaseUrl(), 1);
      killer.on("error", () => {});
      pool.on("error", () => {});
      await killer.query("SELECT pg_terminate_backend($1)", [own.rows[0]!.pid]);
      await killer.end();
      // The pool drops the dead connection; later calls succeed on a fresh one.
      let seq = 0;
      const failures: string[] = [];
      // Retry the same bytes: a later update from this document depends on this one, so skipping it would
      // leave everything after it parked (invisible) on load. The writer works the same way.
      const u = edit(doc, (b) => b.insert(0, [paragraph("after-kill")]));
      for (let attempt = 0; attempt < 3 && seq === 0; attempt++) {
        seq = await append(pool, id, epoch, u).catch((e: Error) => {
          failures.push(e.message);
          return 0;
        });
      }
      // At most one call sees the dead connection; it is discarded, not handed out again.
      expect(failures.length).toBeLessThanOrEqual(1);
      expect(seq).toBeGreaterThan(0);
      expect(text(await stored(id))).toContain("after-kill");
    });

    it("reads its database URL from the environment, with a local default", () => {
      expect(databaseUrl({})).toBe(DEFAULT_DATABASE_URL);
      expect(databaseUrl({ DATABASE_URL: "postgres://x/y" })).toBe("postgres://x/y");
    });
  });
});
