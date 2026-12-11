import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TooLarge } from "../attachments/files.ts";
import { OutOfOrder, RawFiles } from "./raw.ts";

/** An import job's raw upload on disk (M4 PR 2): pieces in order, reads by slice, the bundle, the journal and the sweep. */

let root: string;
let raw: RawFiles;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-raw-"));
  raw = new RawFiles(root);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

let n = 0;
const job = () => `j_rawtest${String(++n).padStart(10, "0")}`;
const body = (...pieces: string[]) => Readable.from(pieces.map((p) => Buffer.from(p)));
const read = async (jobId: string, path: string, size: number, start = 0, end = size) => Buffer.from(await raw.blob(jobId, path, size).slice(start, end).arrayBuffer()).toString();
const bundle = { readerVersion: "3", pages: [], databases: [], attachments: [], report: { items: [] } };

describe("positive", () => {
  it("takes a file in pieces, each from where the last ended, and reads back any slice", async () => {
    const j = job();
    expect(await raw.append(j, "a/b.md", 0, 11, body("hello "), 100)).toBe(6);
    expect(await raw.append(j, "a/b.md", 6, 11, body("wor", "ld"), 100)).toBe(11);
    expect(await read(j, "a/b.md", 11)).toBe("hello world");
    expect(await read(j, "a/b.md", 11, 3, 8)).toBe("lo wo");
  });

  it("keeps the bundle and gives it back", async () => {
    const j = job();
    await raw.saveBundle(j, bundle);
    expect(await raw.loadBundle(j)).toEqual(bundle);
  });

  it("journals the file being read until the read ends", () => {
    const j = job();
    const journal = raw.journal(j);
    expect(journal.interrupted()).toBeNull();
    journal.begin("pages/a.md");
    expect(raw.journal(j).interrupted()).toBe("pages/a.md");
    journal.end();
    expect(journal.interrupted()).toBeNull();
  });

  it("sweeps away jobs that aren't open, and keeps those that are", async () => {
    const own = new RawFiles(join(root, "sweep"));
    const open = job();
    const ended = job();
    await own.append(open, "x", 0, 1, body("x"), 10);
    await own.append(ended, "x", 0, 1, body("x"), 10);
    expect(await own.sweep(async (id) => id === open)).toBe(1);
    expect(await readdir(own.root)).toEqual([open]);
  });
});

describe("negative", () => {
  it("refuses a piece that doesn't start where the file stands, saying where it does", async () => {
    const j = job();
    await raw.append(j, "f", 0, 10, body("abc"), 100);
    const error = await raw.append(j, "f", 5, 10, body("x"), 100).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OutOfOrder);
    expect((error as OutOfOrder).received).toBe(3);
    await expect(raw.append(j, "f", 0, 10, body("x"), 100)).rejects.toBeInstanceOf(OutOfOrder);
  });

  it("refuses a piece past the limit or past the file's size, and keeps the file as it was", async () => {
    const j = job();
    await raw.append(j, "f", 0, 6, body("abc"), 100);
    await expect(raw.append(j, "f", 3, 6, body("defg"), 100)).rejects.toBeInstanceOf(TooLarge);
    await expect(raw.append(j, "f", 3, 100, body("defgh"), 4)).rejects.toThrow(/at most 4 bytes/);
    expect(await read(j, "f", 3)).toBe("abc");
    expect(await raw.append(j, "f", 3, 6, body("def"), 100)).toBe(6);
  });

  it("refuses a name that isn't a job's, and a bundle that was never saved", async () => {
    await expect(raw.append("../etc", "f", 0, 1, body("x"), 10)).rejects.toBeInstanceOf(RangeError);
    expect(() => raw.journal("nope")).toThrow(RangeError);
    await expect(raw.loadBundle(job())).rejects.toThrow();
  });

  it("fails a read of a file shorter than it was declared", async () => {
    const j = job();
    await raw.append(j, "f", 0, 10, body("abc"), 100);
    await expect(read(j, "f", 10)).rejects.toThrow(/shorter/);
  });
});

describe("edge cases", () => {
  it("takes an empty file, and reads empty slices", async () => {
    const j = job();
    expect(await raw.append(j, "empty", 0, 0, body(), 10)).toBe(0);
    expect(await read(j, "empty", 0)).toBe("");
    await raw.append(j, "f", 0, 3, body("abc"), 10);
    expect(await read(j, "f", 3, 2, 2)).toBe("");
    expect(await read(j, "f", 3, 1, 99)).toBe("bc");
  });

  it("keeps two paths apart however they're spelled, Unicode and dots included", async () => {
    const j = job();
    await raw.append(j, "ü/日本.md", 0, 1, body("a"), 10);
    await raw.append(j, "../../escape", 0, 1, body("b"), 10);
    expect(await read(j, "ü/日本.md", 1)).toBe("a");
    expect(await read(j, "../../escape", 1)).toBe("b");
    expect(await readdir(root)).not.toContain("escape");
  });

  it("removes a job's folder, and removing it twice is harmless", async () => {
    const j = job();
    await raw.append(j, "x", 0, 1, body("x"), 10);
    await raw.remove(j);
    await raw.remove(j);
    expect(await readdir(root)).not.toContain(j);
  });

  it("sweeps stray files that aren't a job's folder, and an empty root sweeps nothing", async () => {
    const own = new RawFiles(join(root, "strays"));
    const kept = job();
    await own.append(kept, "x", 0, 1, body("x"), 10);
    await mkdir(join(own.root, "not-a-job"));
    await writeFile(join(own.root, "stray"), "x");
    expect(await own.sweep(async () => true)).toBe(2);
    expect(await readdir(own.root)).toEqual([kept]);
    expect(await new RawFiles(join(root, "missing")).sweep(async () => false)).toBe(0);
  });
});
