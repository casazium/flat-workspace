import { describe, expect, it } from "vitest";
import { crc32 } from "./crc32.ts";
import { CP437_HIGH, decodeCp437 } from "./cp437.ts";
import { isNoisePath, isSystem } from "./noise.ts";
import { stripRoot } from "./root.ts";
import { blobSource, bytesSource } from "./source.ts";

const enc = new TextEncoder();

describe("positive", () => {
  it("gives the standard CRC-32 check value, and continues a running CRC", () => {
    expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(enc.encode("6789"), crc32(enc.encode("12345")))).toBe(0xcbf43926);
  });

  it("decodes CP437: ASCII as itself, and the upper half by the table", () => {
    expect(decodeCp437(enc.encode("plain.md"))).toBe("plain.md");
    expect(decodeCp437(new Uint8Array([0x80, 0x81, 0x9b, 0xe1, 0xff]))).toBe("Çü¢ß ");
    expect([...CP437_HIGH]).toHaveLength(128);
  });

  it("strips one top folder every file shares, and a leading slash", () => {
    expect(stripRoot(["export/a.md", "export/sub/b.md"])).toEqual(["a.md", "sub/b.md"]);
    expect(stripRoot(["/a.md", "/sub/b.md"])).toEqual(["a.md", "sub/b.md"]);
    expect(stripRoot(["/export/a.md", "/export/b.md"])).toEqual(["a.md", "b.md"]);
  });

  it("reads byte and Blob sources by offset", async () => {
    const bytes = enc.encode("0123456789");
    expect(await bytesSource(bytes).read(2, 3)).toEqual(enc.encode("234"));
    const blob = blobSource(new Blob([bytes]));
    expect(blob.size).toBe(10);
    expect(await blob.read(7, 3)).toEqual(enc.encode("789"));
  });

  it("knows the noise operating systems add", () => {
    expect(["__MACOSX/a.md", "a/.DS_Store", "Thumbs.db", "x/DESKTOP.INI", "a/._b.md", "._x/y.md"].map(isNoisePath)).toEqual([true, true, true, true, true, true]);
  });
});

describe("negative", () => {
  it("keeps two top folders, a single loose file, and files beside a folder", () => {
    expect(stripRoot(["a/x.md", "b/y.md"])).toEqual(["a/x.md", "b/y.md"]);
    expect(stripRoot(["note.md"])).toEqual(["note.md"]);
    expect(stripRoot(["a/x.md", "a"])).toEqual(["a/x.md", "a"]);
    expect(stripRoot(["a/x.md", "ab/y.md"])).toEqual(["a/x.md", "ab/y.md"]);
  });

  it("doesn't take ordinary names for noise", () => {
    expect(["notes/a.md", "macosx/a.md", "__MACOSX", "a/thumbs.db.md", "DS_Store", "x._y.md"].map(isNoisePath)).toEqual([false, false, false, false, false, false]);
    // __MACOSX is noise only as a folder; a file of that name is someone's file.
    expect(isSystem("__MACOSX", false)).toBe(false);
    expect(isSystem("thumbs.db", true)).toBe(false);
  });

  it("gives a short read when a source ends early", async () => {
    expect(await bytesSource(enc.encode("abc")).read(2, 10)).toEqual(enc.encode("c"));
  });
});

describe("edge cases", () => {
  it("strips nothing from no files, and keeps a folder's single file at its own name", () => {
    expect(stripRoot([])).toEqual([]);
    expect(stripRoot(["only/one.md"])).toEqual(["one.md"]);
    expect(stripRoot(["//double/a.md", "/double/b.md"])).toEqual(["a.md", "b.md"]);
    expect(stripRoot(["a/b/c.md", "a/b/d.md"])).toEqual(["b/c.md", "b/d.md"]);
  });

  it("checks empty input, and every byte value, the same as a known CRC", () => {
    expect(crc32(new Uint8Array())).toBe(0);
    expect(crc32(Uint8Array.from({ length: 256 }, (_, i) => i))).toBe(0x29058c73);
  });

  it("treats empty path parts and a bare slash as no noise", () => {
    expect(isNoisePath("")).toBe(false);
    expect(isNoisePath("/")).toBe(false);
    expect(isNoisePath("a//b.md")).toBe(false);
  });
});
