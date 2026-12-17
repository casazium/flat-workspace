import { testDatabase } from "@workspace/db/testing";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fileDeletable, UNUSED_KEEP_DAYS } from "../attachments/attachments.ts";
import { DiskFiles, workspaceFolder } from "../attachments/files.ts";
import { checkFiles } from "./check-files.ts";

/**
 * Attachments' files and backups (M7 PR 5; decision 0093): the sweep deletes a file only after a week unused, so a
 * database restored up to a week back still finds it, and the check after a restore lists what doesn't agree.
 */

const db = await testDatabase();
const pool = db.pool;
const root = await mkdtemp(join(tmpdir(), "fw-backup-files-"));
afterAll(async () => {
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date("2027-03-01T00:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
let n = 0;
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

async function workspace(): Promise<string> {
  const ws = `w_files_${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  return ws;
}
async function page(ws: string): Promise<string> {
  const p = `p_files_${++n}`;
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ($1, $2, 'a')", [p, ws]);
  return p;
}
async function attach(ws: string, pageId: string, hash: string): Promise<string> {
  const a = `a_files_attachment_${String(++n).padStart(4, "0")}`;
  await pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ($1, $2, $3, $4, 1, 'image/png', 'x.png')", [a, ws, pageId, hash]);
  return a;
}
const unusedSince = async (ws: string, hash: string) =>
  (await pool.query<{ since: Date }>("SELECT since FROM app.attachment_unused WHERE workspace_id = $1 AND content_hash = $2", [ws, hash])).rows[0]?.since ?? null;

/** A kept file written straight to the store's layout, aged past the sweep's grace for uploads in flight. */
async function keepFile(store: DiskFiles, ws: string, body: string): Promise<string> {
  const hash = hashOf(body);
  const folder = join(store.root, "files", workspaceFolder(ws));
  await mkdir(join(folder, hash.slice(0, 2)), { recursive: true });
  await writeFile(join(folder, "workspace"), ws);
  const path = join(folder, hash.slice(0, 2), hash);
  await writeFile(path, body);
  const old = new Date(Date.now() - 3 * DAY);
  await utimes(path, old, old);
  return hash;
}

describe("positive", () => {
  it(`deletes a file only after ${UNUSED_KEEP_DAYS} days unused, counted from when the sweep first found it so`, async () => {
    const ws = await workspace();
    const hash = hashOf("photo");
    expect(await fileDeletable(pool, ws, hash, { now: T0 })).toBe(false);
    expect(await unusedSince(ws, hash)).toEqual(T0);
    // Looking again doesn't move the start.
    expect(await fileDeletable(pool, ws, hash, { now: at(3 * DAY) })).toBe(false);
    expect(await unusedSince(ws, hash)).toEqual(T0);
    expect(await fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY - 1) })).toBe(false);
    expect(await fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY) })).toBe(true);
    // Forgotten, as the file is about to go.
    expect(await unusedSince(ws, hash)).toBeNull();
  });

  it("keeps a file a row uses, and forgets that it was unused", async () => {
    const ws = await workspace();
    const hash = hashOf("kept");
    expect(await fileDeletable(pool, ws, hash, { now: T0 })).toBe(false);
    await attach(ws, await page(ws), hash);
    // The trigger forgets it as the row is written.
    expect(await unusedSince(ws, hash)).toBeNull();
    expect(await fileDeletable(pool, ws, hash, { now: at(30 * DAY) })).toBe(false);
    expect(await unusedSince(ws, hash)).toBeNull();
  });

  it("sweeps the store by the same rule: a file unused for a week goes, a used one and a newly unused one stay", async () => {
    const store = new DiskFiles(join(root, "sweep"));
    const ws = await workspace();
    const used = await keepFile(store, ws, "used");
    const unused = await keepFile(store, ws, "unused");
    await attach(ws, await page(ws), used);
    const sweep = (now: Date) => store.sweep((w, h, remove) => fileDeletable(pool, w, h, { now, remove }), DAY);
    expect(await sweep(T0)).toBe(0);
    expect(await sweep(at(UNUSED_KEEP_DAYS * DAY - 1))).toBe(0);
    expect(await sweep(at(UNUSED_KEEP_DAYS * DAY))).toBe(1);
    expect(await store.has(ws, used)).toBe(true);
    expect(await store.has(ws, unused)).toBe(false);
  });

  it("checks files against rows after a restore: what's missing, and what nothing names", async () => {
    const store = new DiskFiles(join(root, "check"));
    const ws = await workspace();
    const p = await page(ws);
    const both = await keepFile(store, ws, "both");
    const stray = await keepFile(store, ws, "stray");
    const lost = hashOf("lost");
    await attach(ws, p, both);
    await attach(ws, p, lost);
    await attach(ws, await page(ws), lost);
    const check = await checkFiles(pool, store);
    expect(check.missing).toContainEqual({ workspaceId: ws, hash: lost, attachments: 2 });
    expect(check.missing.filter((m) => m.workspaceId === ws)).toHaveLength(1);
    expect(check.unused).toContainEqual({ workspaceId: ws, folder: workspaceFolder(ws), hash: stray });
    expect(check.unused.some((u) => u.hash === both)).toBe(false);
    expect(check.files).toBe(2);
  });
});

describe("negative", () => {
  it("doesn't delete a file a row came to use after it was found unused, even past the week", async () => {
    const ws = await workspace();
    const hash = hashOf("came back");
    expect(await fileDeletable(pool, ws, hash, { now: T0 })).toBe(false);
    await attach(ws, await page(ws), hash);
    expect(await fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY + 1) })).toBe(false);
  });

  it("counts a file's week again from the start once it was used in between", async () => {
    const ws = await workspace();
    const p = await page(ws);
    const hash = hashOf("again");
    expect(await fileDeletable(pool, ws, hash, { now: T0 })).toBe(false);
    const a = await attach(ws, p, hash);
    await pool.query("DELETE FROM app.attachment WHERE id = $1", [a]);
    // Unused again on day 6: its week starts then, not at T0.
    expect(await fileDeletable(pool, ws, hash, { now: at(6 * DAY) })).toBe(false);
    expect(await fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY) })).toBe(false);
    expect(await fileDeletable(pool, ws, hash, { now: at((6 + UNUSED_KEEP_DAYS) * DAY) })).toBe(true);
  });

  it("names a folder whose workspace can't be told, rather than guessing, and has no file for a bad hash", async () => {
    const store = new DiskFiles(join(root, "unnamed"));
    const folder = join(store.root, "files", "not-a-workspace-folder", "ab");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "a".repeat(64)), "x");
    await writeFile(join(folder, "not-a-hash"), "x");
    const check = await checkFiles(pool, store);
    expect(check.unused).toContainEqual({ workspaceId: null, folder: "not-a-workspace-folder", hash: "a".repeat(64) });
    expect(check.files).toBe(1);
    await expect(store.has("w_x", "not-a-hash")).rejects.toThrow(RangeError);
  });

  it("keeps the record, and the file, when removing it fails, so the next sweep tries again", async () => {
    const ws = await workspace();
    const hash = hashOf("unremovable");
    expect(await fileDeletable(pool, ws, hash, { now: T0 })).toBe(false);
    const remove = async () => {
      throw new Error("disk says no");
    };
    await expect(fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY), remove })).rejects.toThrow("disk says no");
    expect(await unusedSince(ws, hash)).toEqual(T0);
    let removed = 0;
    expect(await fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY), remove: async () => void removed++ })).toBe(true);
    expect(removed).toBe(1);
  });
});

describe("edge cases", () => {
  it("keeps a workspace's file after its purge for the week, without a foreign key to stop it being recorded", async () => {
    const ws = await workspace();
    const hash = hashOf("purged");
    await attach(ws, await page(ws), hash);
    await pool.query("DELETE FROM app.workspace WHERE id = $1", [ws]);
    expect(await fileDeletable(pool, ws, hash, { now: T0 })).toBe(false);
    expect(await fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY) })).toBe(true);
  });

  it("keeps two workspaces' copies of one file apart", async () => {
    const [a, b] = [await workspace(), await workspace()];
    const hash = hashOf("shared bytes");
    await attach(a, await page(a), hash);
    expect(await fileDeletable(pool, b, hash, { now: T0 })).toBe(false);
    expect(await fileDeletable(pool, a, hash, { now: at(UNUSED_KEEP_DAYS * DAY) })).toBe(false);
    expect(await fileDeletable(pool, b, hash, { now: at(UNUSED_KEEP_DAYS * DAY) })).toBe(true);
  });

  it("checks an empty store and an empty folder, and a store that doesn't exist yet", async () => {
    const missing = new DiskFiles(join(root, "never-made"));
    const before = await checkFiles(pool, missing);
    expect(before.files).toBe(0);
    expect(before.unused).toEqual([]);
    const empty = new DiskFiles(join(root, "empty"));
    await mkdir(join(empty.root, "files"), { recursive: true });
    expect((await checkFiles(pool, empty)).files).toBe(0);
    expect(await readdir(join(empty.root, "files"))).toEqual([]);
  });

  it("refuses a hash that isn't one in the table", async () => {
    await expect(pool.query("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ('w', 'xyz', now())")).rejects.toThrow(/check constraint/);
  });

  it("waits for an upload holding the workspace's lock, then leaves the file it named", async () => {
    const ws = await workspace();
    const p = await page(ws);
    const hash = hashOf("uploading");
    expect(await fileDeletable(pool, ws, hash, { now: T0 })).toBe(false);
    // An upload keeps the file and writes its row under this lock (saveAttachment).
    const upload = await pool.connect();
    let removed = 0;
    let sweep: Promise<boolean>;
    try {
      await upload.query("BEGIN");
      await upload.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [ws]);
      sweep = fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY), remove: async () => void removed++ });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(removed).toBe(0);
      await upload.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ('a_files_uploading_0001', $1, $2, $3, 1, 'image/png', 'x.png')", [ws, p, hash]);
      await upload.query("COMMIT");
    } finally {
      upload.release();
    }
    expect(await sweep!).toBe(false);
    expect(removed).toBe(0);
    expect(await unusedSince(ws, hash)).toBeNull();
  });

  it("goes by a record written in SQL, to the microsecond", async () => {
    const ws = await workspace();
    const hash = hashOf("by hand");
    await pool.query("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ($1, $2, $3::timestamptz + interval '1 microsecond')", [ws, hash, T0]);
    expect(await fileDeletable(pool, ws, hash, { now: at(UNUSED_KEEP_DAYS * DAY + 1) })).toBe(true);
    expect(await unusedSince(ws, hash)).toBeNull();
  });
});
