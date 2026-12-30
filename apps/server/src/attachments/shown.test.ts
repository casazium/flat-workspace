import { testDatabase } from "@workspace/db/testing";
import { decodeDoc, encodeDoc, jsonToYDoc, replaceBody } from "@workspace/editor";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { docOf, paragraph, TestWorkspace } from "../exports/testing.ts";
import { usageOf } from "../plans/plans.ts";
import { purgeDeletedWorkspaces } from "../deletion/deletion.ts";
import { refreshGuestRows } from "../upload/guests.ts";
import { AttachmentError, readAttachment, type Reader } from "./attachments.ts";
import { DiskFiles } from "./files.ts";
import { ALONE_KEEP_DAYS, cleanRemovedFiles, COUNT_EVERY_MS, filesWaitingIn, REMOVED_KEEP_DAYS, resetCounts, deleteFile } from "./removed.ts";
import { lookBeforeExport, lookForFiles, RETRY_MS, startLooks, startReading, writeShown } from "./shown.ts";

/**
 * Files outlive their page (docs/design/delete-for-good.md, part 1; decision 0159): who may open one once its own page
 * is in the trash or gone, how the server comes to know where it is shown, and how long it is kept.
 */
const db = await testDatabase();
const pool = db.pool;
let root: string;
let files: DiskFiles;
let ws: TestWorkspace;
let ann: string;
let ben: string;
let gus: string;
let start: number;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-shown-"));
  files = new DiskFiles(root);
});
beforeEach(async () => {
  ws = await TestWorkspace.create(pool, root);
  ann = await ws.person("Ann", "owner");
  ben = await ws.person("Ben", "member");
  gus = await ws.person("Gus", "guest");
  start = Date.now();
});
afterEach(async () => {
  await pool.query("DELETE FROM app.workspace");
  await pool.query("DELETE FROM app.file_look");
});
afterAll(async () => {
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

const image = (id: string) => ({ type: "image", attrs: { id: `b_${id}`, attachmentId: id, url: null, alt: "x" } });
const showing = (...ids: string[]) => docOf(paragraph("t1", "hello"), ...ids.map(image));
const user = (userId: string): Reader => ({ kind: "user", userId });
/** What a reader gets: 200, or the refusal's status. */
const get = (reader: Reader, id: string, version: string | null = null): Promise<number> =>
  readAttachment(pool, files, reader, id, version).then(
    () => 200,
    (error: unknown) => {
      if (error instanceof AttachmentError) return error.status;
      throw error;
    },
  );
const trash = (...ids: string[]) => pool.query("UPDATE app.page SET trashed_at = now() WHERE id = ANY($1)", [ids]);
const destroy = (id: string) => pool.query("DELETE FROM app.page WHERE id = $1", [id]);
const share = async (pageId: string, userId: string) => {
  await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [pageId, userId]);
  const client = await pool.connect();
  try {
    await refreshGuestRows(client, ws.id, [pageId]);
  } finally {
    client.release();
  }
};
const link = async (pageId: string, id = `l_${pageId}`): Promise<Reader> => {
  await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ($1, $2, $3, $4)", [id, pageId, ws.id, ann]);
  return { kind: "link", linkId: id };
};
/** Page A with a file, and page B showing the same file. */
async function copied(more: { parent?: string; owner?: string } = {}): Promise<{ a: string; b: string; id: string }> {
  const a = await ws.page("A");
  const id = await ws.file(a, "x.png", `bytes ${Math.random()}`);
  await ws.body(a, encodeDoc(jsonToYDoc(showing(id))));
  const b = await ws.page("B", { ...more, doc: showing(id) });
  return { a, b, id };
}
const look = (workspaceId = ws.id) => lookForFiles(pool, workspaceId);
const shownOn = async (id: string) => (await pool.query<{ page_id: string }>("SELECT page_id FROM app.attachment_shown WHERE attachment_id = $1 ORDER BY page_id", [id])).rows.map((r) => r.page_id);
const row = async (id: string) => (await pool.query<{ page_id: string | null; after_page: string | null; unused_days: number }>("SELECT page_id, after_page, unused_days FROM app.attachment WHERE id = $1", [id])).rows[0];
const lookRow = async () => (await pool.query<{ asked: string | null; looked: string | null; due: boolean | null }>("SELECT asked, looked, due_at <= now() AS due FROM app.file_look WHERE workspace_id = $1", [ws.id])).rows[0];
/** As if the last look, and every save, were so long ago. */
const pass = async (minutes: number) => {
  await pool.query("UPDATE app.file_look SET looked_at = looked_at - make_interval(mins => $1), due_at = due_at - make_interval(mins => $1)", [minutes]);
  await pool.query("UPDATE page_bodies.page_body SET compacted_at = compacted_at - make_interval(mins => $1)", [minutes]);
  await pool.query("UPDATE page_bodies.page_update SET created_at = created_at - make_interval(mins => $1)", [minutes]);
};
/** Every page saved long before the last look. */
const settled = () => pool.query("UPDATE page_bodies.page_body SET compacted_at = now() - interval '1 day'");
const check = (day: number) => cleanRemovedFiles({ pool, now: () => new Date(start + day * COUNT_EVERY_MS) });
const version = async (pageId: string, doc: object): Promise<string> =>
  (await pool.query<{ id: string }>("INSERT INTO page_bodies.page_history (page_id, snapshot, kind) VALUES ($1, $2, 'edits') RETURNING id", [pageId, Buffer.from(encodeDoc(jsonToYDoc(doc)))])).rows[0]!.id;

describe("positive", () => {
  it("opens a picture for whoever may open a page it was copied to, once its own page is in the trash", async () => {
    const { a, b, id } = await copied();
    await share(b, gus);
    const viewer = await link(b);
    expect([await get(user(ben), id), await get(user(gus), id), await get(viewer, id)]).toEqual([200, 404, 404]);
    await trash(a);
    expect([await get(user(ben), id), await get(user(gus), id), await get(viewer, id)]).toEqual([503, 503, 503]);
    expect(await look()).toBe(true);
    expect([await get(user(ben), id), await get(user(gus), id), await get(viewer, id)]).toEqual([200, 200, 200]);
    expect(await shownOn(id)).toEqual([b]);
  });

  it("opens it still once its own page is deleted for good, and reads the same bytes", async () => {
    const { a, b, id } = await copied();
    await destroy(a);
    await look();
    const { open, attachment } = await readAttachment(pool, files, user(ben), id);
    const read: Buffer[] = [];
    for await (const chunk of await open()) read.push(chunk as Buffer);
    expect(Buffer.concat(read).length).toBe(attachment.size);
    expect(await row(id)).toEqual({ page_id: null, after_page: "shown", unused_days: 0 });
    expect(await shownOn(id)).toEqual([b]);
  });

  it("opens it through a link to a page above the copy", async () => {
    const top = await ws.page("Top");
    const middle = await ws.page("Middle", { parent: top });
    const { a, id } = await copied({ parent: middle });
    await trash(a);
    await look();
    expect(await get(await link(top), id)).toBe(200);
  });

  it("looks by itself soon after a page goes, and says nothing of it", async () => {
    const { a, b, id } = await copied();
    const said: string[] = [];
    const looks = startLooks({ pool, log: (m) => said.push(m) }, 20);
    try {
      await trash(a);
      await vi.waitFor(async () => expect(await shownOn(id)).toEqual([b]), 5_000); // Not by opening it: a try as the look ends asks for another.
      expect([(await lookRow())?.asked, await get(user(ben), id)]).toEqual([null, 200]);
    } finally {
      await looks.stop();
    }
    expect(said).toEqual([]);
  });

  it("finds a copy made after the last look, when someone opens it", async () => {
    const { a, b, id } = await copied();
    await destroy(a);
    await look();
    // Copied on to C, which Gus may open, and taken off B.
    await settled();
    await pass(5);
    const c = await ws.page("C", { doc: showing(id) });
    await share(c, gus);
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    expect(await get(user(gus), id)).toBe(503);
    expect(await lookRow()).toMatchObject({ due: true });
    await look();
    expect(await get(user(gus), id)).toBe(200);
    expect(await shownOn(id)).toEqual([c]);
  });

  it("opens a file only a version in page history shows, for someone who can edit that page", async () => {
    const { a, b, id } = await copied();
    const kept = await version(b, showing(id));
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await settled();
    await destroy(a);
    await look();
    await settled();
    expect(await get(user(ben), id)).toBe(404);
    expect(await get(user(ben), id, kept)).toBe(200);
  });

  it("keeps a file for a week, uncounted, once its page is deleted and nothing shows it", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await check(0);
    expect((await usageOf(pool, ws.id)).storageBytes).toBeGreaterThan(0);
    await destroy(a);
    await look();
    expect(await row(id)).toEqual({ page_id: null, after_page: "alone", unused_days: 0 });
    expect(await usageOf(pool, ws.id)).toMatchObject({ storageBytes: 0, removedBytes: 0 });
    for (let day = 1; day <= ALONE_KEEP_DAYS; day++) expect((await check(day)).deleted, `day ${day}`).toBe(0);
    expect(await filesWaitingIn(pool, ws.id)).toEqual([expect.objectContaining({ id, days: 7, checksLeft: 1, alone: true })]);
    expect((await check(ALONE_KEEP_DAYS + 1)).deleted).toBe(1);
    expect(await row(id)).toBeUndefined();
  });

  it("keeps a file for a month once a page that showed it after its own went no longer does", async () => {
    const { a, b, id } = await copied();
    await destroy(a);
    await check(0);
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    for (let day = 1; day <= REMOVED_KEEP_DAYS; day++) expect((await check(day)).deleted, `day ${day}`).toBe(0);
    expect((await usageOf(pool, ws.id)).storageBytes).toBeGreaterThan(0);
    expect((await check(REMOVED_KEEP_DAYS + 1)).deleted).toBe(1);
  });

  it("looks before an export only when a file's own page is in the trash or gone", async () => {
    const { a, b, id } = await copied();
    const { signal } = new AbortController();
    await lookBeforeExport(pool, ws.id, signal);
    expect(await lookRow()).toBeUndefined();
    await trash(a);
    await lookBeforeExport(pool, ws.id, signal);
    expect(await shownOn(id)).toEqual([b]);
  });
});

describe("negative", () => {
  it("opens nothing for people outside the workspace, removed from it, or with a link that was revoked, and never tells them to wait", async () => {
    const { a, b, id } = await copied();
    const viewer = await link(b);
    const rex = await ws.person("Rex");
    const other = await TestWorkspace.create(pool, root, "Else");
    const out = await other.person("Out", "owner");
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [rex]);
    await pool.query("UPDATE app.page_link SET revoked_at = now()");
    await trash(a);
    const all = async () => [await get(user(rex), id), await get(user(out), id), await get(user("u_nobody"), id), await get(viewer, id), await get({ kind: "link", linkId: "l_nowhere" }, id)];
    expect(await all()).toEqual([404, 404, 404, 404, 404]);
    await look();
    expect(await all()).toEqual([404, 404, 404, 404, 404]);
  });

  it("lets the file's own page decide while it is there, whatever else shows it", async () => {
    const { a, b, id } = await copied();
    await pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [a, ann]);
    await look();
    expect(await shownOn(id)).toEqual([b]);
    expect([await get(user(ann), id), await get(user(ben), id)]).toEqual([200, 404]);
    const kept = await version(b, showing(id));
    expect(await get(user(ben), id, kept)).toBe(404);
  });

  it("doesn't open a copy on someone else's Private page, or one that is in the trash too", async () => {
    const { a, b, id } = await copied({ owner: ann });
    await trash(a);
    await look();
    await settled();
    expect([await get(user(ann), id), await get(user(ben), id)]).toEqual([200, 404]);
    await trash(b);
    await look();
    await settled();
    expect([await get(user(ann), id), await get(await link(b), id)]).toEqual([404, 404]);
    // Kept, all the same: a page in the trash can be put back.
    expect(await shownOn(id)).toEqual([b]);
    await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [b]);
    expect(await get(user(ann), id)).toBe(200);
  });

  it("doesn't open a copy through a link to another page", async () => {
    const { a, id } = await copied();
    const elsewhere = await ws.page("Elsewhere");
    await trash(a);
    await look();
    await settled();
    expect(await get(await link(elsewhere), id)).toBe(404);
  });

  it("shows a version's file to nobody who can't edit its page, nor by a version that doesn't show it", async () => {
    const { a, b, id } = await copied();
    const kept = await version(b, showing(id));
    const without = await version(b, showing());
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await share(b, gus);
    const viewer = await link(b);
    await destroy(a);
    await look();
    await settled();
    expect([await get(user(gus), id, kept), await get(viewer, id, kept)]).toEqual([404, 404]);
    for (const wrong of [without, "", "nonsense", "'; DROP TABLE x", "00000000-0000-4000-8000-000000000000"]) expect(await get(user(ben), id, wrong), wrong).toBe(404);
    // A version of another workspace's page names the file, as someone who kept its id could make one do.
    const other = await TestWorkspace.create(pool, root, "Else");
    const out = await other.person("Out", "owner");
    const theirs = await version(await other.page("Theirs", { doc: showing(id) }), showing(id));
    expect(await get(user(out), id, theirs)).toBe(404);
  });

  it("doesn't take a page of another workspace for one that shows the file", async () => {
    const { a, id } = await copied();
    const other = await TestWorkspace.create(pool, root, "Else");
    const out = await other.person("Out", "owner");
    await other.page("Theirs", { doc: showing(id) });
    await trash(a);
    await look();
    await look(other.id);
    expect(await get(user(out), id)).toBe(404);
    expect(await shownOn(id)).toHaveLength(1);
  });

  it("answers 404 once a look has found the file nowhere the reader can open, and asks for no other", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await trash(a);
    expect(await get(user(ben), id)).toBe(503);
    await look();
    await settled();
    expect([await get(user(ben), id), await get(user(ben), id)]).toEqual([404, 404]);
    expect(await lookRow()).toMatchObject({ asked: null });
  });

  it("goes on with other workspaces when one can't be read, and tries that one again a minute later", async () => {
    const { a, id } = await copied();
    const other = await TestWorkspace.create(pool, root, "Else");
    const theirs = await other.page("A2");
    const second = await other.file(theirs, "y.png", "y");
    await other.page("B2", { doc: showing(second) });
    await trash(a, theirs);
    let broken = true;
    let now = 0;
    const failing = new Proxy(pool, {
      get(target, key) {
        if (key === "query")
          return (sql: string, values?: unknown[]) => (broken && sql.startsWith("SELECT id FROM app.attachment") && values?.[0] === ws.id ? Promise.reject(new Error("secret words")) : target.query(sql, values));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const said: string[] = [];
    const looks = startLooks({ pool: failing, log: (m) => said.push(m), now: () => now }, 10);
    try {
      await vi.waitFor(async () => expect(await shownOn(second)).toHaveLength(1), 5_000);
      await vi.waitFor(() => expect(said.length).toBeGreaterThan(0));
      broken = false;
      await new Promise((r) => setTimeout(r, 100));
      expect(said).toEqual([`looking for the files pages share failed in workspace ${ws.id}: Error`]);
      expect(await shownOn(id)).toEqual([]);
      now = RETRY_MS;
      await vi.waitFor(async () => expect(await shownOn(id)).toHaveLength(1), 5_000);
    } finally {
      await looks.stop();
    }
  });

  it("logs that it couldn't ask what is due, and goes on asking", async () => {
    const { a, id } = await copied();
    await trash(a);
    let times = 0;
    const failing = new Proxy(pool, {
      get(target, key) {
        if (key === "query") return (sql: string, values?: unknown[]) => (++times <= 2 ? Promise.reject(times === 1 ? new Error("x") : "odd") : target.query(sql, values));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const said: string[] = [];
    const looks = startLooks({ pool: failing, log: (m) => said.push(m) }, 10);
    try {
      await vi.waitFor(async () => expect(await shownOn(id)).toHaveLength(1), 5_000);
    } finally {
      await looks.stop();
    }
    expect(said).toEqual(["looking for the files pages share failed: Error", "looking for the files pages share failed: unknown error"]);
  });

  it("writes nothing when its transaction fails, and stays asked", async () => {
    const { a, id } = await copied();
    await trash(a);
    const reading = await startReading(pool, ws.id);
    await expect(writeShown(pool, ws.id, { ...reading, seq: "not a number" })).rejects.toThrow();
    expect(await shownOn(id)).toEqual([]);
    expect((await lookRow())?.asked).not.toBeNull();
  });
});

describe("edge cases", () => {
  it("looks again when a page goes while it reads", async () => {
    const { a, id } = await copied();
    await trash(a);
    const late = await ws.page("Late");
    const second = await ws.file(late, "z.png", "z");
    await ws.page("Copy", { doc: showing(second) });
    await lookForFiles(pool, ws.id, { between: async () => void (await trash(late)) });
    expect(await shownOn(id)).toHaveLength(1);
    expect((await lookRow())?.asked).not.toBeNull();
    await look();
    expect((await lookRow())?.asked).toBeNull();
  });

  it("writes nothing over a look that began later", async () => {
    const { a, b, id } = await copied();
    await trash(a);
    await lookForFiles(pool, ws.id, {
      between: async () => {
        await ws.body(b, encodeDoc(jsonToYDoc(showing())));
        await look();
      },
    });
    expect(await shownOn(id)).toEqual([]);
  });

  it("leaves out a page and a file deleted between the reading and the writing", async () => {
    const { a, b, id } = await copied();
    const c = await ws.page("C", { doc: showing(id) });
    const gone = await ws.file(a, "g.png", "g");
    await ws.body(c, encodeDoc(jsonToYDoc(showing(id, gone))));
    await trash(a);
    await lookForFiles(pool, ws.id, {
      between: async () => {
        await destroy(b);
        await pool.query("DELETE FROM app.attachment WHERE id = $1", [gone]);
      },
    });
    expect(await shownOn(id)).toEqual([c]);
    expect(await shownOn(gone)).toEqual([]);
  });

  it("waits for a deletion under way in the workspace instead of colliding with it", async () => {
    const { a, b, id } = await copied();
    await trash(a);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [ws.id]);
      await client.query("DELETE FROM app.page WHERE id = $1", [b]);
      let done = false;
      const looking = look().then(() => (done = true));
      await vi.waitFor(async () => expect((await pool.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rowCount).toBe(1), 5_000);
      expect(done).toBe(false);
      await client.query("COMMIT");
      await looking;
    } finally {
      client.release();
    }
    expect(await shownOn(id)).toEqual([]);
  });

  it("keeps a file uploaded while it reads from being taken for one nothing shows", async () => {
    const { a } = await copied();
    let late = "";
    await lookForFiles(pool, ws.id, {
      between: async () => {
        late = await ws.file(a, "late.png", "late");
        await destroy(a);
      },
    });
    expect(await row(late)).toEqual({ page_id: null, after_page: null, unused_days: 0 });
    await look();
    expect((await row(late))?.after_page).toBe("alone");
  });

  it("sees a copy pasted but not merged yet, and one taken out but not merged yet", async () => {
    const { a, b, id } = await copied();
    const c = await ws.page("C", { doc: showing() });
    const edit = async (pageId: string, doc: object) => {
      const { rows } = await pool.query<{ snapshot: Buffer }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
      const open = decodeDoc(new Uint8Array(rows[0]!.snapshot));
      const before = Y.encodeStateVector(open);
      replaceBody(open, doc as never);
      await pool.query("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2)", [pageId, Buffer.from(Y.encodeStateAsUpdate(open, before))]);
      open.destroy();
    };
    await edit(b, showing());
    await edit(c, showing(id));
    await trash(a);
    await look();
    expect(await shownOn(id)).toEqual([c]);
  });

  it("starts the days again when the file's page goes, and gives a file found in the week its month", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await ws.body(a, encodeDoc(jsonToYDoc(showing())));
    await pool.query("UPDATE app.attachment SET unused_days = 20 WHERE id = $1", [id]);
    await destroy(a);
    await look();
    expect(await row(id)).toMatchObject({ after_page: "alone", unused_days: 0 });
    // Looked for again, nothing starts over.
    await pool.query("UPDATE app.attachment SET unused_days = 3 WHERE id = $1", [id]);
    await look();
    expect(await row(id)).toMatchObject({ after_page: "alone", unused_days: 3 });
    await ws.body(b, encodeDoc(jsonToYDoc(showing(id))));
    await look();
    expect(await row(id)).toMatchObject({ after_page: "shown", unused_days: 0 });
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await look();
    expect(await row(id)).toMatchObject({ after_page: "shown", unused_days: 0 });
  });

  it("keeps a file past its week while a version shows it, and counts it toward storage from then", async () => {
    const { a, b, id } = await copied();
    await version(b, showing(id));
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await destroy(a);
    for (let day = 0; day <= ALONE_KEEP_DAYS + 1; day++) expect((await check(day)).deleted, `day ${day}`).toBe(0);
    expect(await row(id)).toMatchObject({ after_page: "shown" });
    expect((await usageOf(pool, ws.id)).storageBytes).toBeGreaterThan(0);
  });

  it("gives a file whose page was deleted its whole month after a backup is restored", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await destroy(a);
    await check(0);
    await resetCounts(pool);
    for (let day = 1; day <= REMOVED_KEEP_DAYS + 1; day++) expect((await check(day)).deleted, `day ${day}`).toBe(0);
    expect((await check(REMOVED_KEEP_DAYS + 2)).deleted).toBe(1);
    expect(await row(id)).toBeUndefined();
  });

  it("asks at most once a minute, however many ask", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await trash(a);
    await look();
    // A page was saved as it looked, so a copy may have been missed.
    await pool.query("UPDATE page_bodies.page_body SET compacted_at = now() WHERE page_id = $1", [b]);
    expect([await get(user(ben), id), await get(user(ann), id)]).toEqual([503, 503]);
    const first = await lookRow();
    expect(first).toMatchObject({ due: false });
    expect(await get(user(ben), id)).toBe(503);
    expect(await lookRow()).toEqual(first);
    // Nobody's look begins before then; one after the page goes does.
    const looks = startLooks({ pool, log: () => {} }, 10);
    try {
      await new Promise((r) => setTimeout(r, 100));
      expect((await lookRow())?.looked).toBe(first?.looked);
      await pool.query("UPDATE app.file_look SET looked_at = looked_at - interval '10 seconds' WHERE workspace_id = $1", [ws.id]);
      await trash(b);
      await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [a]);
      await trash(a);
      await vi.waitFor(async () => expect((await lookRow())?.asked).toBeNull(), 5_000);
    } finally {
      await looks.stop();
    }
  });

  it("sees an unmerged save since the last look as a reason to look again", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await trash(a);
    await look();
    await settled();
    expect(await get(user(ben), id)).toBe(404);
    await pool.query("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, '\\x0000')", [b]);
    expect(await get(user(ben), id)).toBe(503);
  });

  it("leaves a deleted workspace until it is restored, and drops the asking of one that is purged", async () => {
    const { a, id } = await copied();
    await trash(a);
    await pool.query("UPDATE app.workspace SET deleted_at = now() WHERE id = $1", [ws.id]);
    const other = await TestWorkspace.create(pool, root, "Purged");
    const page = await other.page("P");
    await other.file(page, "p.png", "p");
    await pool.query("UPDATE app.workspace SET deleted_at = now() - interval '40 days' WHERE id = $1", [other.id]);
    await purgeDeletedWorkspaces(pool);
    const waiting = async () => (await pool.query<{ workspace_id: string }>("SELECT workspace_id FROM app.file_look")).rows.map((r) => r.workspace_id).sort();
    await pool.query("SELECT app.ask_file_look($1)", [other.id]);
    expect(await waiting()).toEqual([ws.id, other.id].sort());
    const looks = startLooks({ pool, log: () => {} }, 10);
    try {
      await vi.waitFor(async () => expect(await waiting()).toEqual([ws.id]), 5_000);
      expect(await shownOn(id)).toEqual([]);
      await pool.query("UPDATE app.workspace SET deleted_at = NULL WHERE id = $1", [ws.id]);
      await vi.waitFor(async () => expect(await shownOn(id)).toHaveLength(1), 5_000);
    } finally {
      await looks.stop();
    }
  });

  it("stops between two pages having written nothing, and before a workspace it hasn't begun", async () => {
    const { a, id } = await copied();
    await trash(a);
    let asked = 0;
    expect(await lookForFiles(pool, ws.id, { stopped: () => ++asked > 1 })).toBe(false);
    let closing = false;
    expect(await lookForFiles(pool, ws.id, { stopped: () => closing, between: async () => void (closing = true) })).toBe(false);
    const stop = new AbortController();
    stop.abort();
    await lookBeforeExport(pool, ws.id, stop.signal);
    expect(await shownOn(id)).toEqual([]);
    const looks = startLooks({ pool, log: () => {} }, 60_000);
    await looks.stop();
    expect((await lookRow())?.asked).not.toBeNull();
  });

  it("looks at a workspace with no files at all, and one whose page can't be read as ours", async () => {
    await pool.query("SELECT app.ask_file_look($1)", [ws.id]);
    expect(await look()).toBe(true);
    expect((await lookRow())?.asked).toBeNull();
    const { a, b, id } = await copied();
    await pool.query("UPDATE page_bodies.page_body SET snapshot = $2 WHERE page_id = $1", [b, Buffer.from(`\xff\xff ${id} \xff`, "latin1")]);
    await trash(a);
    await look();
    expect(await get(user(ben), id)).toBe(200);
  });
});

/** Findings of the access review: what the last look says may be old by the time someone asks. */
const save = async (pageId: string, doc: object) => {
  await ws.body(pageId, encodeDoc(jsonToYDoc(doc)));
  await pool.query("UPDATE page_bodies.page_body SET compacted_at = now() WHERE page_id = $1", [pageId]);
};

describe("positive, a page saved since the last look", () => {
  it("still opens a file for a page's readers when a save left it there", async () => {
    const { a, b, id } = await copied();
    await share(b, gus);
    const viewer = await link(b);
    await trash(a);
    await look();
    await save(b, showing(id));
    expect([await get(user(gus), id), await get(viewer, id)]).toEqual([200, 200]);
  });

  it("opens a version's file while the plan keeps the version", async () => {
    const { a, b, id } = await copied();
    const kept = await version(b, showing(id));
    await save(b, showing());
    await destroy(a);
    await look();
    expect(await get(user(ben), id, kept)).toBe(200);
  });
});

describe("negative, a page saved since the last look", () => {
  it("closes a file at once to the readers of a page it was taken off, merged or not", async () => {
    const { a, b, id } = await copied();
    await share(b, gus);
    const viewer = await link(b);
    await trash(a);
    await look();
    await settled();
    expect([await get(user(gus), id), await get(viewer, id)]).toEqual([200, 200]);
    await save(b, showing());
    expect([await get(user(gus), id), await get(viewer, id)]).toEqual([503, 503]);
    await look();
    await settled();
    expect([await get(user(gus), id), await get(viewer, id)]).toEqual([404, 404]);
  });

  it("doesn't open a file by a version older than the plan keeps, though it isn't deleted yet", async () => {
    const { a, b, id } = await copied();
    const old = await version(b, showing(id));
    await pool.query("UPDATE page_bodies.page_history SET taken_at = now() - interval '400 days' WHERE id = $1", [old]);
    await save(b, showing());
    await destroy(a);
    await look();
    await settled();
    expect(await get(user(ben), id, old)).toBe(404);
  });

  it("answers 404 to a link that no longer works, and asks for no look", async () => {
    const { a, b, id } = await copied();
    const viewer = await link(b);
    await trash(a);
    const now = async () => [await get(viewer, id), (await lookRow())?.asked ?? null];
    expect((await now())[0]).toBe(503);
    await look();
    await save(b, showing(id));
    for (const [off, on] of [
      ["UPDATE app.workspace SET links_enabled = false WHERE id = $1", "UPDATE app.workspace SET links_enabled = true WHERE id = $1"],
      ["UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND role = 'owner'", "UPDATE app.workspace_member SET removed_at = NULL WHERE workspace_id = $1"],
    ] as const) {
      await pool.query(off, [ws.id]);
      expect(await now(), off).toEqual([404, null]);
      await pool.query(on, [ws.id]);
      expect(await get(viewer, id)).toBe(200);
    }
  });
});

describe("edge cases, a page saved since the last look", () => {
  it("opens a file by another page still showing it when the first was saved without it", async () => {
    const { a, b, id } = await copied();
    await ws.page("C", { doc: showing(id) });
    await trash(a);
    await look();
    await save(b, showing());
    expect(await get(user(ben), id)).toBe(200);
  });

  it("asks a dead link's few questions however many pages show the file", async () => {
    const { a, b, id } = await copied();
    for (let i = 0; i < 30; i++) await ws.page(`C${i}`, { parent: b, doc: showing(id) });
    const viewer = await link(b);
    await trash(a);
    await look();
    await pool.query("UPDATE app.page_link SET revoked_at = now()");
    let asked = 0;
    const counting = new Proxy(pool, {
      get(target, key) {
        if (key === "query") return (sql: string, values?: unknown[]) => (asked++, target.query(sql, values));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    await expect(readAttachment(counting, files, viewer, id)).rejects.toThrow("not found");
    expect(asked).toBeLessThan(12);
  });

  it("waits ten seconds between looks when a page goes to the trash and back over and over", async () => {
    const { a, id } = await copied();
    await trash(a);
    await look();
    await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [a]);
    await trash(a);
    expect(await lookRow()).toMatchObject({ due: false });
    expect(await get(user(ben), id)).toBe(200);
  });

  it("looks again ten seconds after a look during which a page went to the trash", async () => {
    const { a, b } = await copied();
    await trash(a);
    await look();
    const reading = await startReading(pool, ws.id);
    await trash(b);
    await writeShown(pool, ws.id, reading);
    const { rows } = await pool.query("SELECT asked IS NOT NULL AS asked, due_at >= looked_at + interval '10 seconds' AS later FROM app.file_look WHERE workspace_id = $1", [ws.id]);
    expect(rows).toEqual([{ asked: true, later: true }]);
  });
});

/** Findings of the review of running it live. */
const holding = async (sql: string, values: unknown[], during: () => Promise<void>) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql, values);
    await during();
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
};

describe("positive, several servers and long deletions", () => {
  it("looks at a workspace once, however many servers there are", async () => {
    const { a, id } = await copied();
    await trash(a);
    let readings = 0;
    const counting = new Proxy(pool, {
      get(target, key) {
        if (key === "query") return (sql: string, values?: unknown[]) => (sql.startsWith("SELECT id FROM app.attachment") && values?.[0] === ws.id && readings++, target.query(sql, values));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const servers = [1, 2, 3].map(() => startLooks({ pool: counting, log: () => {} }, 5));
    try {
      await vi.waitFor(async () => expect((await lookRow())?.asked).toBeNull(), 5_000);
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      await Promise.all(servers.map((s) => s.stop()));
    }
    expect(readings).toBe(1);
    expect(await shownOn(id)).toHaveLength(1);
  });

  it("leaves a workspace another server finished since it asked what is due", async () => {
    const { a, id } = await copied();
    await trash(a);
    let [rounds, readings] = [0, 0];
    const slow = new Proxy(pool, {
      get(target, key) {
        if (key === "query")
          return async (sql: string, values?: unknown[]) => {
            if (sql.startsWith("SELECT id FROM app.attachment") && values?.[0] === ws.id) readings++;
            const result = await target.query(sql, values);
            if (sql.startsWith("SELECT w.id FROM app.file_look") && ++rounds === 1) await look();
            return result;
          };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const said: string[] = [];
    const looks = startLooks({ pool: slow, log: (m) => said.push(m) }, 5);
    try {
      await vi.waitFor(() => expect(rounds).toBeGreaterThan(2));
    } finally {
      await looks.stop();
    }
    expect({ readings, said, shown: (await shownOn(id)).length }).toEqual({ readings: 0, said: [], shown: 1 });
  });

  it("answers a reader at once while a page is being deleted in the same workspace", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await trash(a);
    await look();
    await holding("SELECT app.ask_file_look($1)", [ws.id], async () => {
      const answer = await Promise.race([get(user(ben), id), new Promise((r) => setTimeout(() => r("waited"), 2_000))]);
      expect(answer).toBe(503);
    });
  });
});

describe("negative, several servers and long deletions", () => {
  it("says once a minute that the database is away, not at every try", async () => {
    let now = 0;
    let tries = 0;
    const away = { query: () => (tries++, Promise.reject(new Error("away"))) } as unknown as typeof pool;
    const said: string[] = [];
    const looks = startLooks({ pool: away, log: (m) => said.push(m), now: () => now }, 5);
    try {
      await vi.waitFor(() => expect(tries).toBeGreaterThan(5));
      expect(said).toHaveLength(1);
      now = RETRY_MS;
      const before = tries;
      await vi.waitFor(() => expect(tries).toBeGreaterThan(before + 3));
      expect(said).toHaveLength(2);
    } finally {
      await looks.stop();
    }
  });

  it("gives its claim back when it stops part way, so a restart looks at once", async () => {
    const { a } = await copied();
    await trash(a);
    let looks: ReturnType<typeof startLooks> | null = null;
    let stopped: Promise<void> | null = null;
    const stopping = new Proxy(pool, {
      get(target, key) {
        if (key === "query") return (sql: string, values?: unknown[]) => (sql.startsWith("SELECT id FROM app.attachment") && (stopped ??= looks!.stop()), target.query(sql, values));
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    looks = startLooks({ pool: stopping, log: () => {} }, 5);
    await vi.waitFor(() => expect(stopped).not.toBeNull());
    await stopped;
    expect(await lookRow()).toMatchObject({ due: true });
  });
});

describe("edge cases, several servers and long deletions", () => {
  it("goes on with other workspaces while one's row is held by a deletion", async () => {
    const { a } = await copied();
    const other = await TestWorkspace.create(pool, root, "Else");
    const theirs = await other.page("A2");
    const second = await other.file(theirs, "y.png", "y");
    await other.page("B2", { doc: showing(second) });
    await trash(a, theirs);
    await holding("SELECT 1 FROM app.file_look WHERE workspace_id = $1 FOR UPDATE", [ws.id], async () => {
      const looks = startLooks({ pool, log: () => {} }, 5);
      try {
        await vi.waitFor(async () => expect(await shownOn(second)).toHaveLength(1), 3_000);
      } finally {
        await looks.stop();
      }
    });
  });

  it.each([
    ["an upload", "SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", (id: string) => look(id)],
    ["a page's deletion", "SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", async (id: string) => deleteFile(pool, id, "a_none")],
  ])("waits for %s under way", async (_, lock, work) => {
    const { a } = await copied();
    await trash(a);
    let done = false;
    let working: Promise<unknown> | null = null;
    await holding(lock, [ws.id], async () => {
      working = work(ws.id).then(() => (done = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
    });
    await working;
    expect(done).toBe(true);
  });

  it("asks for a look for a save that began just before the last one, and not for one well before", async () => {
    const { a, b, id } = await copied();
    await ws.body(b, encodeDoc(jsonToYDoc(showing())));
    await trash(a);
    await look();
    await settled();
    const saved = (seconds: number) => pool.query("UPDATE page_bodies.page_body SET compacted_at = (SELECT looked_at FROM app.file_look WHERE workspace_id = $1) - make_interval(secs => $3) WHERE page_id = $2", [ws.id, b, seconds]);
    await saved(11);
    expect(await get(user(ben), id)).toBe(404);
    await saved(5);
    expect(await get(user(ben), id)).toBe(503);
  });
});
