import { testDatabase } from "@workspace/db/testing";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { createReadStream } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { docOf, paragraph, TestWorkspace } from "../exports/testing.ts";
import { usageOf } from "../plans/plans.ts";
import { ScannerDown, SCANNING_OFF, type Scanning } from "../scan/scanning.ts";
import { AttachmentError, copyAttachment, readAttachment, type CopyOptions } from "./attachments.ts";
import { DiskFiles } from "./files.ts";
import { cleanRemovedFiles, COUNT_EVERY_MS } from "./removed.ts";
import { lookForFiles } from "./shown.ts";

/**
 * A page's own copy of a file pasted on it (decision 0160): who may have one, what it costs, and that it outlives the
 * page it was copied from.
 */
const db = await testDatabase();
const pool = db.pool;
let root: string;
let files: DiskFiles;
let ws: TestWorkspace;
let ann: string;
let ben: string;
let gus: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-copies-"));
  files = new DiskFiles(root);
});
beforeEach(async () => {
  ws = await TestWorkspace.create(pool, root);
  ann = await ws.person("Ann", "owner");
  ben = await ws.person("Ben", "member");
  gus = await ws.person("Gus", "guest");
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
const copy = (userId: string, id: string, pageId: string, more: Partial<CopyOptions> = {}) => copyAttachment(pool, files, { id, userId, pageId, maxBytes: 1024, quotaBytes: 4096, ...more });
/** The status a copy is refused with. */
const refused = (made: Promise<unknown>): Promise<number | string> =>
  made.then(
    () => "copied",
    (error: unknown) => {
      if (error instanceof AttachmentError) return error.status;
      throw error;
    },
  );
const mayRead = (userId: string, id: string) =>
  readAttachment(pool, files, { kind: "user", userId }, id).then(
    () => true,
    () => false,
  );
const share = (pageId: string, userId: string, level: "view" | "edit") => pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, $3)", [pageId, userId, level]);
const rows = async (pageId: string) => (await pool.query<{ id: string; name: string; workspace_id: string; created_by: string; unused_days: number }>("SELECT id, name, workspace_id, created_by, unused_days FROM app.attachment WHERE page_id = $1 ORDER BY created_at, id", [pageId])).rows;
const trash = (id: string) => pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [id]);
async function bytesOf(userId: string, id: string): Promise<string> {
  const { open } = await readAttachment(pool, files, { kind: "user", userId }, id);
  const parts: Buffer[] = [];
  for await (const part of await open()) parts.push(part as Buffer);
  return Buffer.concat(parts).toString();
}
const temporary = () => readdir(join(root, "tmp")).catch(() => [] as string[]);

describe("positive", () => {
  it("gives the page a copy that its readers may open, though they can't open the page it came from", async () => {
    const from = await ws.page("Ann's", { owner: ann });
    const to = await ws.page("Plan");
    const id = await ws.file(from, "x.png", "the picture");
    await share(to, gus, "view");
    const made = await copy(ann, id, to);
    expect(made).toEqual({ id: expect.stringMatching(/^a_[A-Za-z0-9_-]{24}$/), size: 11, mediaType: expect.any(String), name: "x.png" });
    expect(made.id).not.toBe(id);
    expect([await mayRead(ben, id), await mayRead(gus, id)]).toEqual([false, false]);
    expect([await mayRead(ben, made.id), await mayRead(gus, made.id)]).toEqual([true, true]);
    expect(await bytesOf(ben, made.id)).toBe("the picture");
    expect((await rows(to))[0]).toMatchObject({ id: made.id, workspace_id: ws.id, created_by: ann });
  });

  it("costs no storage in the same workspace", async () => {
    const from = await ws.page("A");
    const to = await ws.page("B");
    const id = await ws.file(from, "x.png", "the picture");
    const before = await usageOf(pool, ws.id);
    await copy(ben, id, to);
    expect(await usageOf(pool, ws.id)).toEqual(before);
  });

  it("stays when the page it came from is deleted for good, and when that page's file goes", async () => {
    const from = await ws.page("A");
    const to = await ws.page("B");
    const id = await ws.file(from, "x.png", "the picture");
    const made = await copy(ben, id, to);
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await pool.query("DELETE FROM app.attachment WHERE id = $1", [id]);
    expect(await bytesOf(ben, made.id)).toBe("the picture");
  });

  it("copies the bytes to another workspace, which counts and scans them as an upload", async () => {
    const other = await TestWorkspace.create(pool, root, "Other");
    const theirs = await other.person("Olu", "owner");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [other.id, ben]);
    const id = await ws.file(await ws.page("A"), "x.png", "the picture");
    const to = await other.page("B");
    const seen: string[] = [];
    const made = await copy(ben, id, to, {
      scanning: scanningWith(async (stream) => {
        for await (const part of stream) seen.push(String(part));
      }),
    });
    expect(seen.join("")).toBe("the picture");
    expect(await rows(to)).toMatchObject([{ id: made.id, name: "x.png", workspace_id: other.id, created_by: ben }]);
    expect(await bytesOf(theirs, made.id)).toBe("the picture");
    expect(await mayRead(theirs, id)).toBe(false);
    expect((await usageOf(pool, other.id)).storageBytes).toBe(11);
  });
});

function scanningWith(check: (stream: NodeJS.ReadableStream) => Promise<void>): Scanning {
  return { ...SCANNING_OFF, check: async (open: () => NodeJS.ReadableStream) => (await check(open()), { engine: "test" }) } as unknown as Scanning;
}

describe("negative", () => {
  it("refuses a page the person can't edit, can't see, or that is in the trash or doesn't exist", async () => {
    const id = await ws.file(await ws.page("A"), "x.png", "x");
    const seen = await ws.page("Seen");
    await share(seen, gus, "view");
    const shared = await ws.page("Guest's file");
    const theirs = await ws.file(shared, "y.png", "y");
    await share(shared, gus, "view");
    const gone = await ws.page("Gone", { trashed: true });
    expect(await refused(copy(gus, theirs, seen))).toBe(403);
    expect(await refused(copy(ben, id, await ws.page("Ann's", { owner: ann })))).toBe(404);
    expect(await refused(copy(ben, id, gone))).toBe(404);
    expect(await refused(copy(ben, id, "p_none"))).toBe(404);
  });

  it("refuses a file the person can't open, as if it weren't there", async () => {
    const hidden = await ws.file(await ws.page("Ann's", { owner: ann }), "x.png", "secret");
    const to = await ws.page("B");
    expect(await refused(copy(ben, hidden, to))).toBe(404);
    expect(await refused(copy(ben, "a_nothing0000000000000", to))).toBe(404);
    expect(await refused(copy(ben, "'; --", to))).toBe(404);
    expect(await rows(to)).toEqual([]);
  });

  it("refuses a file found to hold malware", async () => {
    const id = await ws.file(await ws.page("A"), "x.png", "bad", { verdict: "infected" });
    const to = await ws.page("B");
    expect(await refused(copy(ben, id, to))).toBe(422);
    expect(await rows(to)).toEqual([]);
  });

  it("refuses a copy to another workspace that has no room, or while files can't be checked, and keeps nothing", async () => {
    const other = await TestWorkspace.create(pool, root, "Other");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, ben]);
    const id = await ws.file(await ws.page("A"), "x.png", "eleven byte");
    const to = await other.page("B");
    expect(await refused(copy(ben, id, to, { quotaBytes: 10 }))).toBe(413);
    const down = scanningWith(async () => {
      throw new ScannerDown("files can't be checked for malware right now");
    });
    expect(await refused(copy(ben, id, to, { scanning: down }))).toBe(503);
    expect(await rows(to)).toEqual([]);
    expect(await temporary()).toEqual([]);
  });

  it("refuses one whose bytes are missing when another workspace needs them", async () => {
    const other = await TestWorkspace.create(pool, root, "Other");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, ben]);
    const id = await ws.file(await ws.page("A"), "x.png", "lost", { missing: true });
    expect(await refused(copy(ben, id, await other.page("B")))).toBe(404);
  });
});

describe("edge cases", () => {
  it("gives a page's own file back as it is, cut and pasted on the page", async () => {
    const page = await ws.page("A");
    const id = await ws.file(page, "x.png", "x");
    expect((await copy(ben, id, page)).id).toBe(id);
    expect(await rows(page)).toHaveLength(1);
  });

  it("makes one copy for a page, however often and by however many at once the file is pasted", async () => {
    const id = await ws.file(await ws.page("A"), "x.png", "x");
    const to = await ws.page("B");
    const made = await Promise.all(Array.from({ length: 8 }, (_, i) => copy(i % 2 === 0 ? ann : ben, id, to)));
    expect(new Set(made.map((m) => m.id)).size).toBe(1);
    expect((await copy(ben, made[0]!.id, to)).id).toBe(made[0]!.id);
    expect(await rows(to)).toHaveLength(1);
  });

  it("waits for an upload under way in the workspace, so two pastes at once can't each make a copy", async () => {
    const id = await ws.file(await ws.page("A"), "x.png", "x");
    const to = await ws.page("B");
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [ws.id]);
      let done = false;
      const made = copy(ben, id, to).finally(() => (done = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect([done, await rows(to)]).toEqual([false, []]);
      await holder.query("COMMIT");
      const { id: mine } = await made;
      expect(await rows(to)).toMatchObject([{ id: mine }]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  });

  it("gives each of a page's own files back as itself, two alike included", async () => {
    const page = await ws.page("A");
    const [one, two] = [await ws.file(page, "x.png", "same"), await ws.file(page, "x.png", "same")];
    expect([(await copy(ben, one, page)).id, (await copy(ben, two, page)).id]).toEqual([one, two]);
  });

  it("keeps two files with the same bytes and different names apart", async () => {
    const from = await ws.page("A");
    const [one, two] = [await ws.file(from, "one.txt", "same"), await ws.file(from, "two.txt", "same")];
    const to = await ws.page("B");
    await copy(ben, one, to);
    expect((await copy(ben, two, to)).name).toBe("two.txt");
    expect((await rows(to)).map((r) => r.name).sort()).toEqual(["one.txt", "two.txt"]);
  });

  it("starts the days again of a copy that had been off the page, before the page is saved", async () => {
    const id = await ws.file(await ws.page("A"), "x.png", "x");
    const to = await ws.page("B");
    const made = await copy(ben, id, to);
    await pool.query("UPDATE app.attachment SET unused_days = 30 WHERE id = $1", [made.id]);
    await pool.query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, now())", [ws.id]);
    expect((await copy(ben, id, to)).id).toBe(made.id);
    await cleanRemovedFiles({ pool, now: () => new Date(Date.now() + COUNT_EVERY_MS + 1000) });
    expect((await rows(to)).map((r) => [r.id, r.unused_days])).toEqual([[made.id, 1]]);
  });

  it("copies one whose own page is in the trash or gone, for whoever may open another page that shows it", async () => {
    const from = await ws.page("A");
    const id = await ws.file(from, "x.png", "x");
    await ws.page("Shows it", { doc: docOf(paragraph("t1", "hello"), image(id)) });
    const to = await ws.page("B");
    await trash(from);
    // Not looked for yet: the page asks again.
    expect(await refused(copy(ben, id, to))).toBe(503);
    await lookForFiles(pool, ws.id);
    expect(await mayRead(ben, (await copy(ben, id, to)).id)).toBe(true);
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await lookForFiles(pool, ws.id);
    expect(await refused(copy(ben, id, await ws.page("C")))).toBe("copied");
  });

  it("counts bytes that only a deleted page's file held, and refuses them when the workspace is full", async () => {
    const from = await ws.page("A");
    const id = await ws.file(from, "x.png", "eleven byte");
    await ws.page("Shows it", { doc: docOf(paragraph("t1", "hello"), image(id)) });
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await lookForFiles(pool, ws.id);
    await pool.query("UPDATE app.attachment SET after_page = 'alone' WHERE id = $1", [id]);
    expect((await usageOf(pool, ws.id)).storageBytes).toBe(0);
    const to = await ws.page("B");
    expect(await refused(copy(ben, id, to, { quotaBytes: 10 }))).toBe(413);
    expect(await refused(copy(ben, id, to, { quotaBytes: 11 }))).toBe("copied");
    expect((await usageOf(pool, ws.id)).storageBytes).toBe(11);
  });

  it("copies one the workspace is over its storage with, since it costs nothing more", async () => {
    const id = await ws.file(await ws.page("A"), "x.png", "eleven byte");
    expect(await refused(copy(ben, id, await ws.page("B"), { quotaBytes: 1 }))).toBe("copied");
  });

  it("makes one copy in another workspace for many who ask at once, and keeps no second set of bytes behind", async () => {
    const other = await TestWorkspace.create(pool, root, "Other");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, ben]);
    const id = await ws.file(await ws.page("A"), "x.png", "x");
    const to = await other.page("B");
    const made = await Promise.all(Array.from({ length: 4 }, () => copy(ben, id, to)));
    expect(new Set(made.map((m) => m.id)).size).toBe(1);
    expect(await rows(to)).toHaveLength(1);
    expect(await temporary()).toEqual([]);
  });

  it("goes on when the file fails to open once it's asked for", async () => {
    const other = await TestWorkspace.create(pool, root, "Other");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, ben]);
    const id = await ws.file(await ws.page("A"), "x.png", "x");
    const to = await other.page("B");
    // Fails at once, before the access check of the upload is back.
    const broken = Object.create(files) as DiskFiles;
    broken.open = async () => createReadStream(join(root, "no", "such", "file"));
    await expect(copyAttachment(pool, broken, { id, userId: ben, pageId: to, maxBytes: 1024, quotaBytes: 4096 })).rejects.toThrow();
    expect(await rows(to)).toEqual([]);
    expect(await temporary()).toEqual([]);
  });

  it("makes one copy in another workspace too, and none of a page body it isn't given", async () => {
    const other = await TestWorkspace.create(pool, root, "Other");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, ben]);
    const id = await ws.file(await ws.page("A"), "x.png", "x");
    const to = await other.page("B");
    const made = await copy(ben, id, to);
    expect((await copy(ben, id, to)).id).toBe(made.id);
    expect(await rows(to)).toHaveLength(1);
    // A body naming the copy is one the workspace's own check finds.
    await other.body(to, encodeDoc(jsonToYDoc(docOf(paragraph("t1", "hello"), image(made.id)))));
    expect(await lookForFiles(pool, other.id)).toBe(true);
  });
});
