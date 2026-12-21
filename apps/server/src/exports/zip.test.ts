import { openDrop } from "@workspace/import";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dosTime, ZIP_LIMITS, ZipFileWriter } from "./zip.ts";

/** The export's ZIP writer (decision 0120), read back by our own reader and by the system's `unzip`. */

const run = promisify(execFile);
const MADE = new Date("2026-12-21T10:20:31Z");
const bytes = (s: string) => new TextEncoder().encode(s);
async function* pieces(...parts: string[]) {
  for (const p of parts) yield bytes(p);
}
let dir: string;
let n = 0;
const next = () => join(dir, `${++n}.zip`);
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "fw-export-zip-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function read(path: string): Promise<Record<string, string>> {
  const { files, refused } = await openDrop([{ path: "a.zip", file: new Blob([await readFile(path)]) }]);
  expect(refused).toEqual([]);
  return Object.fromEntries(await Promise.all(files.map(async (f) => [f.path, new TextDecoder().decode(await f.read(f.size))])));
}

describe("positive", () => {
  it("writes compressed and stored entries that our reader and unzip both read, and returns the file's size", async () => {
    const path = next();
    const zip = await ZipFileWriter.create(path, MADE);
    await zip.add("Acme/a.md", bytes("hello ".repeat(1000)));
    await zip.store("Acme/_files/b.bin", pieces("one", "two", ""), 6);
    const size = await zip.finish();
    expect((await stat(path)).size).toBe(size);
    expect(size).toBeLessThan(1000);
    expect(await read(path)).toEqual({ "Acme/a.md": "hello ".repeat(1000), "Acme/_files/b.bin": "onetwo" });
    expect((await run("unzip", ["-t", path])).stdout).toContain("No errors detected");
  });

  it("is readable only by the server's own user", async () => {
    const path = next();
    await (await ZipFileWriter.create(path, MADE)).finish();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe("negative", () => {
  it("refuses a path already taken, a name of no bytes or too many, and a file that isn't as long as its record says", async () => {
    const path = next();
    const zip = await ZipFileWriter.create(path, MADE);
    await expect(ZipFileWriter.create(path, MADE)).rejects.toThrow("EEXIST");
    await expect(zip.add("", bytes("x"))).rejects.toThrow("an entry's name");
    await expect(zip.add("x".repeat(65_536), bytes("x"))).rejects.toThrow("an entry's name");
    await expect(zip.store("short", pieces("ab"), 3)).rejects.toThrow(/^an entry holds fewer bytes than its record says$/);
    await expect(zip.store("long", pieces("ab", "cd"), 3)).rejects.toThrow(/^an entry holds more bytes than its record says$/);
    await zip.abandon();
    await zip.abandon();
  });
});

describe("edge cases", () => {
  it("writes an empty archive, an empty entry of each kind, and a Unicode name", async () => {
    const none = next();
    expect(await (await ZipFileWriter.create(none, MADE)).finish()).toBe(22);
    const path = next();
    const zip = await ZipFileWriter.create(path, MADE);
    await zip.add("é/李 🙂.md", bytes(""));
    await zip.store("empty", pieces(), 0);
    await zip.finish();
    expect(await read(path)).toEqual({ "é/李 🙂.md": "", empty: "" });
  });

  it("writes ZIP64 records once a size, an offset or the count passes its field", async () => {
    for (const limits of [{ ...ZIP_LIMITS, max16: 2 }, { ...ZIP_LIMITS, max32: 40 }, { max32: 1, max16: 1 }]) {
      const path = next();
      const zip = await ZipFileWriter.create(path, MADE, limits);
      await zip.store("a", pieces("x".repeat(60)), 60);
      await zip.add("b", bytes("b"));
      await zip.store("c", pieces("ccc"), 3);
      await zip.finish();
      const raw = await readFile(path);
      expect(raw.includes(Buffer.from([0x50, 0x4b, 6, 6]))).toBe(true);
      expect((await run("unzip", ["-t", path])).stdout).toContain("No errors detected");
      expect((await run("unzip", ["-p", path, "c"])).stdout).toBe("ccc");
    }
    const plain = next();
    const zip = await ZipFileWriter.create(plain, MADE, { ...ZIP_LIMITS, max16: 2 });
    await zip.add("one", bytes("1"));
    await zip.finish();
    expect((await readFile(plain)).includes(Buffer.from([0x50, 0x4b, 6, 6]))).toBe(false);
  });

  it("keeps a time within what MS-DOS can write", () => {
    expect(dosTime(MADE)).toEqual({ date: (46 << 9) | (12 << 5) | 21, time: (10 << 11) | (20 << 5) | 15 });
    expect(dosTime(new Date("1970-06-01T00:00:00Z")).date >> 9).toBe(0);
    expect(dosTime(new Date("2200-06-01T00:00:00Z")).date >> 9).toBe(127);
  });
});
