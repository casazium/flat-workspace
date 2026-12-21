import { testDatabase } from "@workspace/db/testing";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DiskFiles } from "../attachments/files.ts";
import { buildArchive, type Progress } from "./archive.ts";
import { ExportFiles, NO_ROOM, SPARE_BYTES } from "./files.ts";
import { inlineBuild, TOO_BIG, workerHost } from "./host.ts";
import { newExportId } from "./jobs.ts";
import { takeSnapshot } from "./snapshot.ts";
import { SpoolReader } from "./spool.ts";
import { docOf, everything, paragraph, TestWorkspace, unzipped } from "./testing.ts";

/** Writing the archive from a snapshot, here and in a worker thread, and where exports are kept (decision 0120). */
vi.setConfig({ testTimeout: 30_000 });

const db = await testDatabase();
const pool = db.pool;
let root: string;
let files: DiskFiles;
let n = 0;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-export-archive-"));
  files = new DiskFiles(root);
});
afterAll(async () => {
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

async function snapshot(fill: (ws: TestWorkspace, me: string) => Promise<void>, name = "Acme") {
  const ws = await TestWorkspace.create(pool, root, name);
  const me = await ws.person("Ann", "owner");
  await fill(ws, me);
  const dir = join(root, `work-${++n}`);
  await mkdir(dir);
  const index = await takeSnapshot(pool, { workspaceId: ws.id, userId: me, scope: "workspace" }, dir, { scanned: false, has: (w, h) => files.has(w, h), room: async () => {} });
  return { ws, me, dir, index, job: { dir, out: join(dir, "x.zip"), files: root } };
}
const exists = (path: string) => stat(path).then(() => true, () => false);

describe("positive", () => {
  it("writes the same archive in a worker thread as here, into one folder named for the workspace, reporting progress", async () => {
    const { job } = await snapshot(async (ws) => {
      for (let i = 0; i < 5; i++) await ws.file(await ws.page(`Page ${i}`, { doc: docOf(paragraph("b1", `text ${i}`)) }), `f${i}.txt`, `file ${i}`);
    }, "Acme: a/b");
    const seen: Progress[] = [];
    const built = await workerHost()({ ...job, out: job.out + ".worker" }, { report: (p) => seen.push(p), signal: new AbortController().signal });
    expect(built).toEqual({ bytes: (await stat(job.out + ".worker")).size });
    expect(seen.at(-1)).toEqual({ done: 10, total: 10 });
    await buildArchive(job);
    const [there, here] = [await unzipped(job.out + ".worker"), await unzipped(job.out)];
    expect([...there]).toEqual([...here]);
    const folders = new Set([...here.keys()].map((p) => p.split("/")[0]));
    expect(folders.size).toBe(1);
    expect([...folders][0]).toMatch(/^Acme/);
  });

  it("anchors a comment to the block its text is in now, where splitting moved it", async () => {
    const { job } = await snapshot(async (ws) => {
      const page = await ws.page("Talk", { doc: docOf(paragraph("b_one", "alpha beta gamma")) });
      await ws.thread(page, "b_one", null, "about beta", [6, 10]);
      const loose = await ws.thread(page, "b_one", null, "lost anchor", [0, 5]);
      await pool.query("UPDATE app.comment_thread SET anchor_start = 'not base64!', anchor_end = 'x' WHERE id = $1", [loose]);
      await pool.query("UPDATE app.comment_thread SET block_id = 'b_before_the_split' WHERE page_id = $1 AND id <> $2", [page, loose]);
    });
    await buildArchive(job);
    const all = everything(await unzipped(job.out));
    expect(all).toContain("about beta");
    expect(all).toContain("lost anchor");
    expect(all).not.toContain("b_before_the_split");
  });
});

describe("negative", () => {
  it("stops a worker that is cancelled, out of memory, failing or gone, and never starts one already cancelled", async () => {
    const { job } = await snapshot(async (ws) => void (await ws.page("One")));
    const signal = new AbortController().signal;
    const report = () => {};
    await expect(workerHost()(job, { report, signal: AbortSignal.abort(new Error("cancelled first")) })).rejects.toThrow("cancelled first");
    const spin = join(root, "spin.mjs");
    await writeFile(spin, "for (;;);");
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error("cancelled")), 100);
    await expect(workerHost({ url: new URL(`file://${spin}`) })(job, { report, signal: stop.signal })).rejects.toThrow("cancelled");
    const eat = join(root, "eat.mjs");
    await writeFile(eat, "const a = []; for (;;) a.push(new Array(1000).fill(Math.random()));");
    await expect(workerHost({ memoryMb: 32, url: new URL(`file://${eat}`) })(job, { report, signal })).rejects.toThrow(TOO_BIG);
    const leave = join(root, "leave.mjs");
    await writeFile(leave, "process.exit(3);");
    await expect(workerHost({ url: new URL(`file://${leave}`) })(job, { report, signal })).rejects.toThrow("the export's worker stopped (3)");
    await expect(workerHost()({ ...job, dir: join(root, "nowhere") }, { report, signal })).rejects.toThrow("ENOENT");
  });

  it("gives a worker none of the server's environment", async () => {
    const { job } = await snapshot(async () => {});
    const tell = join(root, "env.mjs");
    await writeFile(tell, 'import { parentPort } from "node:worker_threads"; parentPort.postMessage({ failed: JSON.stringify(process.env) });');
    await expect(workerHost({ url: new URL(`file://${tell}`) })(job, { report: () => {}, signal: new AbortController().signal })).rejects.toThrow(/^\{\}$/);
  });

  it("leaves no archive behind when a file is gone, a snapshot is cut short, or it is stopped partway", async () => {
    const { job, ws, index } = await snapshot(async (w) => void (await w.file(await w.page("One", { doc: docOf(paragraph("b1", "text")) }), "a.txt", "a bytes")));
    await rm(join(root, "files"), { recursive: true });
    await expect(buildArchive(job)).rejects.toThrow("is gone");
    expect(await exists(job.out)).toBe(false);
    const short = await snapshot(async (w) => void (await w.page("One", { doc: docOf(paragraph("b1", "text")) })));
    await truncate(join(short.dir, "records.bin"), 3);
    await expect(buildArchive(short.job)).rejects.toThrow("cut short");
    expect(await exists(short.job.out)).toBe(false);
    const spool = await SpoolReader.open(job.dir);
    await expect(spool.database("toString")).rejects.toThrow("the snapshot has no database");
    expect(await spool.body("constructor")).toBeNull();
    expect(await spool.threads("constructor")).toEqual([]);
    await spool.close();
    expect(index.workspace.id).toBe(ws.id);
    const two = await snapshot(async (w) => void (await w.page("Two")));
    await expect(inlineBuild(two.job, { report: () => {}, signal: AbortSignal.abort(new Error("stopped")) })).rejects.toThrow("stopped");
    expect(await exists(two.job.out)).toBe(false);
  });

  it("refuses an id or a token that isn't one, and an export the disk hasn't room for", async () => {
    const store = new ExportFiles(join(root, "exports-a"), async () => SPARE_BYTES + 200);
    expect(() => store.zip("../../etc", "0".repeat(32))).toThrow("not an export's id");
    expect(() => store.zip(newExportId(), "../x")).toThrow("not an export's token");
    await expect(store.remove("..")).rejects.toThrow("not an export's id");
    await store.room(100);
    await expect(store.room(101)).rejects.toThrow(NO_ROOM);
    for (const [free, low] of [[SPARE_BYTES / 2, false], [SPARE_BYTES / 2 - 1, true]] as const) expect(await new ExportFiles(store.root, async () => free).low()).toBe(low);
    await new ExportFiles(join(root, "exports-real")).room(0);
  });
});

describe("edge cases", () => {
  it("names a page whose text can't be read, and writes the rest", async () => {
    const { job } = await snapshot(async (ws) => {
      await ws.body(await ws.page("Broken one"), new Uint8Array([1, 2, 3]));
      await ws.page("Fine", { doc: docOf(paragraph("b1", "fine text")) });
    });
    await buildArchive(job);
    const found = await unzipped(job.out);
    const manifest = new TextDecoder().decode([...found].find(([p]) => p.endsWith("/workspace.yaml"))![1]);
    expect(manifest.match(/the text of .*Broken one/g)).toHaveLength(1);
    expect(everything(found)).toContain("fine text");
  });

  it("reads a page's later updates, not only its snapshot", async () => {
    const { job } = await snapshot(async (ws) => {
      const { encodeDoc, jsonToYDoc } = await import("@workspace/editor");
      const page = await ws.page("Edited", { doc: docOf(paragraph("b1", "from the snapshot")) });
      await pool.query("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2)", [page, Buffer.from(encodeDoc(jsonToYDoc(docOf(paragraph("b2", "from an update")))))]);
    });
    await buildArchive(job);
    const all = everything(await unzipped(job.out));
    expect(all).toContain("from the snapshot");
    expect(all).toContain("from an update");
  });

  it("keeps each server's files apart, and sweeps folders no job owns but nothing else", async () => {
    const store = new ExportFiles(join(root, "exports-b"));
    expect(await store.sweep(async () => new Set())).toBe(0);
    const [id, other] = [newExportId(), newExportId()];
    const [a, b] = ["a".repeat(32), "b".repeat(32)];
    for (const token of [a, b]) {
      await store.work(id, token);
      await writeFile(store.zip(id, token), token);
    }
    expect((await stat(await store.work(id, a))).mode & 0o777).toBe(0o700);
    await store.removeWork(id, a);
    expect(await store.open(id, a)).toBeNull();
    // A server that died making it left its files, which go once another's are ready.
    await store.work(id, "c".repeat(32));
    await writeFile(store.zip(id, "c".repeat(32)), "half made");
    await store.keepOnlyZip(id, b);
    expect(await readdir(join(store.root, id))).toEqual([`${b}.zip`]);
    const file = (await store.open(id, b))!;
    expect((await file.readFile()).toString()).toBe(b);
    await file.close();
    await store.work(other, a);
    await writeFile(join(store.root, "README"), "not an export's");
    expect(await store.sweep(async (ids) => new Set(ids.filter((i) => i === id)))).toBe(1);
    expect(await exists(join(store.root, other))).toBe(false);
    expect(await exists(store.zip(id, b))).toBe(true);
    expect(await readFile(join(store.root, "README"), "utf8")).toBe("not an export's");
  });
});
