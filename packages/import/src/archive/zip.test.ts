import { deflateSync, Inflate, inflateSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { LIMITS } from "../limits.ts";
import { crc32 } from "./crc32.ts";
import { CP437_HIGH } from "./cp437.ts";
import { blobSource, bytesSource, type ByteSource } from "./source.ts";
import { ArchiveError, BREATHE_EVERY, INFLATE_CHUNK, readZip } from "./zip.ts";
import { extraField, unicodePath, writeZip, zerosStream, type WriteEntry } from "./zip-writer.ts";

const text = (b: Uint8Array) => new TextDecoder().decode(b);
const list = (entries: WriteEntry[], options?: Parameters<typeof writeZip>[1]) => readZip(bytesSource(writeZip(entries, options)));
const BIG = 1024 * 1024 * 1024;

/** Counts what is read from a source, to prove what wasn't. */
function counting(bytes: Uint8Array): ByteSource & { readBytes: number } {
  const source = { size: bytes.length, readBytes: 0, read: async (o: number, l: number) => ((source.readBytes += l), bytes.subarray(o, o + l)) };
  return source;
}
async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ArchiveError);
    return (error as ArchiveError).reason.code + ": " + (error as ArchiveError).reason.text;
  }
  throw new Error("expected a refusal");
}

describe("positive", () => {
  it("reads stored and deflated entries, with their sizes", async () => {
    const page = "# Title\n\nBody text.\n".repeat(200);
    const l = await list([{ name: "a.md", data: page }, { name: "b.csv", data: "x,y\n1,2\n", method: 0 }]);
    expect(l.files.map((f) => [f.path, f.size])).toEqual([
      ["a.md", page.length],
      ["b.csv", 8],
    ]);
    expect(text(await l.files[0]!.read(BIG))).toBe(page);
    expect(text(await l.files[1]!.read(BIG))).toBe("x,y\n1,2\n");
    expect(l).toMatchObject({ refused: [], ignored: [], truncated: false });
  });

  it("reads entries whose sizes follow the data (data descriptors), from the central directory", async () => {
    const l = await list([{ name: "d.md", data: "described", descriptor: true }, { name: "e.md", data: "plain" }]);
    expect(await Promise.all(l.files.map(async (f) => text(await f.read(BIG))))).toEqual(["described", "plain"]);
  });

  it("decodes names as UTF-8, flagged or not, and as CP437 otherwise", async () => {
    const cp437 = new Uint8Array([0x63, 0x61, 0x66, 0x82, 0x2e, 0x6d, 0x64]); // "café.md" in CP437
    const l = await list([{ name: "日本/ページ.md", data: "1", utf8: true }, { name: "naïve.md", data: "2" }, { name: cp437, data: "3" }]);
    expect(l.files.map((f) => f.path)).toEqual(["日本/ページ.md", "naïve.md", "café.md"]);
  });

  it("uses an Info-ZIP Unicode path field that matches its name", async () => {
    const raw = new Uint8Array([0x72, 0x82, 0x2e, 0x6d, 0x64]);
    const l = await list([{ name: raw, data: "x", extra: unicodePath(raw, "résumé.md") }]);
    expect(l.files[0]!.path).toBe("résumé.md");
  });

  it("reads ZIP64 sizes and offsets, and a ZIP64 end record", async () => {
    const l = await list([{ name: "a.md", data: "sixty-four", zip64: true }, { name: "b.md", data: "b" }], { zip64End: true });
    expect(l.files.map((f) => [f.path, f.size])).toEqual([
      ["a.md", 10],
      ["b.md", 1],
    ]);
    expect(text(await l.files[0]!.read(BIG))).toBe("sixty-four");
  });

  it("reads from a Blob a piece at a time", async () => {
    const zip = writeZip([{ name: "a.md", data: "from a blob" }]);
    const l = await readZip(blobSource(new Blob([zip])));
    expect(text(await l.files[0]!.read(BIG))).toBe("from a blob");
  });

  it("lists a ZIP inside the ZIP as a file, without opening it", async () => {
    const inner = writeZip([{ name: "inner.md", data: "hidden" }]);
    const l = await list([{ name: "nested.zip", data: inner, method: 0 }]);
    expect(l.files.map((f) => f.path)).toEqual(["nested.zip"]);
    expect(await l.files[0]!.read(BIG)).toEqual(inner);
  });
});

describe("negative", () => {
  it("refuses what isn't a ZIP", async () => {
    for (const bytes of [new TextEncoder().encode("# just markdown\n"), new Uint8Array(0), new Uint8Array(21)]) {
      expect(await refusal(readZip(bytesSource(bytes)))).toBe("archive-not-zip: not a ZIP archive");
    }
  });

  it("refuses encrypted entries, symbolic links and unknown methods, and keeps the rest", async () => {
    const l = await list([
      { name: "secret.md", data: "x", flags: 1 },
      { name: "link.md", data: "target.md", method: 0, external: 0o120777 << 16 },
      { name: "lzma.md", data: "x", method: 14, raw: new Uint8Array([1, 2, 3]) },
      { name: "ok.md", data: "fine" },
    ]);
    expect(l.files.map((f) => f.path)).toEqual(["ok.md"]);
    expect(l.refused.map((r) => [r.path, r.reason.code])).toEqual([
      ["secret.md", "archive-encrypted"],
      ["link.md", "archive-link"],
      ["lzma.md", "archive-method"],
    ]);
    expect(l.refused[2]!.reason.text).toBe("compression method 14 isn't supported");
  });

  it("stops an entry that under-declares its size at the declared count, not after inflating it all", async () => {
    // About 4 MB of zeros, declared as 1,000 bytes.
    const l = await list([{ name: "liar.md", raw: zerosStream(16_000), size: 1000, crc: crc32(new Uint8Array(1000)) }]);
    expect(l.files[0]!.size).toBe(1000);
    expect(await refusal(l.files[0]!.read(BIG))).toBe("archive-damaged: damaged archive entry: more data than the archive declared");
  });

  it("refuses a bomb that declares its size before inflating any of it", async () => {
    // Declared at 300 MB against a 200 MB limit; the data needn't really be 300 MB for the refusal to come first.
    const data = new Uint8Array(1024);
    const source = counting(writeZip([{ name: "bomb.md", data, size: 300 * 1024 * 1024 }]));
    const l = await readZip(source);
    const before = source.readBytes;
    expect(await refusal(l.files[0]!.read(200 * 1024 * 1024))).toBe("import-too-large: import is too large");
    expect(source.readBytes - before).toBe(0);
  });

  it("refuses an entry that over-declares its size, or whose checksum doesn't match", async () => {
    const l = await list([
      { name: "short.md", data: "abc", size: 10 },
      { name: "crc.md", data: "abc", crc: 1 },
      { name: "stored.md", data: "abc", method: 0, size: 2 },
    ]);
    expect(await refusal(l.files[0]!.read(BIG))).toContain("less data than the archive declared");
    expect(await refusal(l.files[1]!.read(BIG))).toContain("checksum doesn't match");
    expect(await refusal(l.files[2]!.read(BIG))).toContain("stored entry's sizes differ");
  });

  it("refuses broken compressed data, a missing local header, and data past the end", async () => {
    const good = writeZip([{ name: "a.md", data: "hello" }]);
    const garbage = await list([{ name: "g.md", data: "x".repeat(50), raw: new Uint8Array([0xff, 0xff, 0xff, 0xff]) }]);
    expect(await refusal(garbage.files[0]!.read(BIG))).toContain("couldn't inflate");
    const noHeader = good.slice();
    noHeader[0] = 0;
    expect(await refusal((await readZip(bytesSource(noHeader))).files[0]!.read(BIG))).toContain("entry header missing");
    const pastEnd = await list([{ name: "p.md", data: "hello", compressed: 10_000 }]);
    expect(await refusal(pastEnd.files[0]!.read(BIG))).toContain("runs past the end");
    const cut = await list([{ name: "c.md", data: "y".repeat(5_000), raw: deflateSync(new TextEncoder().encode("y".repeat(5_000))).subarray(0, 4) }]);
    expect(await refusal(cut.files[0]!.read(BIG))).toMatch(/couldn't inflate|less data/);
  });

  it("refuses a damaged central directory, a split archive and a missing ZIP64 record", async () => {
    const good = writeZip([{ name: "a.md", data: "hello" }]);
    const directoryAt = new DataView(good.buffer).getUint32(good.length - 6, true);
    const broken = good.slice();
    broken[directoryAt] = 0;
    expect(await refusal(readZip(bytesSource(broken)))).toContain("central directory entry missing");
    expect(await refusal(list([{ name: "a.md", data: "x" }], { disk: 1 }))).toContain("split across several files");
    const z64 = writeZip([{ name: "a.md", data: "x" }], { zip64End: true });
    const noLocator = z64.slice();
    noLocator[z64.length - 22 - 20] = 0;
    expect(await refusal(readZip(bytesSource(noLocator)))).toContain("ZIP64 record missing");
    const pointsAway = good.slice();
    new DataView(pointsAway.buffer).setUint32(good.length - 6, good.length + 100, true);
    expect(await refusal(readZip(bytesSource(pointsAway)))).toContain("points past the end");
  });

  it("refuses a ZIP64 field that's cut short, and a central directory entry that runs off the end", async () => {
    const short = await refusal(list([{ name: "a.md", data: "x", size: 0xffffffff, extra: extraField(0x0001, new Uint8Array(4)) }]));
    expect(short).toContain("ZIP64 field cut short");
    const good = writeZip([{ name: "a.md", data: "hello" }]);
    const v = new DataView(good.buffer);
    const directoryAt = v.getUint32(good.length - 6, true);
    v.setUint16(directoryAt + 28, 500, true);
    expect(await refusal(readZip(bytesSource(good)))).toContain("cut short");
  });
});

describe("edge cases", () => {
  it("pauses as it lists many entries, so other work goes on meanwhile", async () => {
    const zip = writeZip(Array.from({ length: 3 * BREATHE_EVERY }, (_, i) => ({ name: `${i}.txt`, data: new Uint8Array(), method: 0 })));
    let turns = 0;
    const other = setInterval(() => turns++, 0);
    const listing = await readZip(blobSource(new Blob([zip])), 4 * BREATHE_EVERY);
    clearInterval(other);
    expect(listing.files).toHaveLength(3 * BREATHE_EVERY);
    expect(turns).toBeGreaterThanOrEqual(2);
  });

  it("lists an empty archive as empty, and one entry as one", async () => {
    expect(await list([])).toEqual({ files: [], refused: [], ignored: [], truncated: false });
    expect((await list([{ name: "only.md", data: "" }])).files).toHaveLength(1);
    expect(await (await list([{ name: "empty.md", data: "" }])).files[0]!.read(BIG)).toEqual(new Uint8Array());
    expect(await (await list([{ name: "empty.md", data: "", method: 0 }])).files[0]!.read(0)).toEqual(new Uint8Array());
  });

  it("skips folders, and ignores and lists archive noise", async () => {
    const l = await list([
      { name: "export/", data: "" },
      { name: "export/a.md", data: "a" },
      { name: "__MACOSX/export/._a.md", data: "junk" },
      { name: "export/.DS_Store", data: "junk" },
      { name: "export/Thumbs.db", data: "junk" },
      { name: "export/desktop.ini", data: "junk" },
      { name: "export/._b.md", data: "junk" },
    ]);
    expect(l.files.map((f) => f.path)).toEqual(["export/a.md"]);
    expect(l.ignored.map((i) => i.path)).toEqual(["__MACOSX/export/._a.md", "export/.DS_Store", "export/Thumbs.db", "export/desktop.ini", "export/._b.md"]);
    expect(new Set(l.ignored.map((i) => i.why))).toEqual(new Set(["system file"]));
  });

  it("caps the listing at LIMITS.files entries, and marks one more as truncated", async () => {
    const entries = (n: number) => Array.from({ length: n }, (_, i): WriteEntry => ({ name: `p${i}.md`, data: "", method: 0 }));
    const atLimit = await list(entries(LIMITS.files));
    expect(atLimit.files).toHaveLength(LIMITS.files);
    expect(atLimit.truncated).toBe(false);
    const over = await list(entries(LIMITS.files + 1));
    expect(over.files).toHaveLength(LIMITS.files);
    expect(over.truncated).toBe(true);
    // Refusals count toward the cap too.
    const mixed = await readZip(bytesSource(writeZip([{ name: "a.md", data: "x", flags: 1 }, { name: "b.md", data: "y" }])), 1);
    expect([mixed.refused.length, mixed.files.length, mixed.truncated]).toEqual([1, 0, true]);
  });

  it("ignores a Unicode path field that doesn't match, or is broken, and decodes every CP437 byte", async () => {
    const raw = new Uint8Array([0x61, 0x2e, 0x6d, 0x64]);
    const stale = await list([{ name: raw, data: "x", extra: unicodePath(raw, "other.md", 12345) }]);
    expect(stale.files[0]!.path).toBe("a.md");
    const broken = extraField(0x7075, new Uint8Array([1, ...new Uint8Array(new Uint32Array([crc32(raw)]).buffer), 0xff, 0xfe]));
    expect((await list([{ name: raw, data: "x", extra: broken }])).files[0]!.path).toBe("a.md");
    const every = Uint8Array.from({ length: 128 }, (_, i) => 0x80 + i);
    expect((await list([{ name: every, data: "x" }])).files[0]!.path).toBe(CP437_HIGH);
    // An extra field whose length runs past its block is ignored, not trusted.
    const ragged = new Uint8Array([0x75, 0x70, 0xff, 0x00, 1, 2]);
    expect((await list([{ name: "r.md", data: "x", extra: ragged }])).files[0]!.path).toBe("r.md");
  });

  it("finds the end record behind a comment that contains its signature", async () => {
    const fake = new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...new Uint8Array(30)]);
    const l = await list([{ name: "a.md", data: "x" }], { comment: fake });
    expect(l.files.map((f) => f.path)).toEqual(["a.md"]);
    // Bytes appended after the archive don't hide it either.
    const padded = new Uint8Array([...writeZip([{ name: "b.md", data: "y" }]), ...new Uint8Array(100)]);
    expect((await readZip(bytesSource(padded))).files.map((f) => f.path)).toEqual(["b.md"]);
  });

  it("keeps each push within one chunk, and stops a lying bomb after its first", async () => {
    expect(INFLATE_CHUNK).toBeLessThanOrEqual(16 * 1024);
    // A 32 KB stream that inflates to about 5 MB of zeros: several chunks, each producing over a megabyte.
    const matches = 20_000;
    const packed = zerosStream(matches);
    expect(packed.length).toBeGreaterThan(2 * INFLATE_CHUNK);
    // Compared natively: an element-by-element toEqual over megabytes is itself slow.
    expect(Buffer.from(inflateSync(packed)).equals(Buffer.alloc(1 + 258 * matches))).toBe(true);
    const l = await list([{ name: "bomb.md", raw: packed, size: 10, crc: 0 }]);
    const push = vi.spyOn(Inflate.prototype, "push");
    try {
      expect(await refusal(l.files[0]!.read(BIG))).toContain("more data than the archive declared");
      const sizes = push.mock.calls.map(([chunk]) => chunk.length);
      expect(sizes).toEqual([INFLATE_CHUNK]);
    } finally {
      push.mockRestore();
    }
    // An honest entry is pushed a chunk at a time, all the way through. 64 KB that barely compresses spans eight
    // chunks and stays cheap to checksum (a CRC over megabytes is slow under coverage on CI).
    let x = 2463534242;
    const noise = Uint8Array.from({ length: 64 * 1024 }, () => {
      // xorshift32: deterministic, and close enough to random that deflate can't shrink it.
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return x & 0xff;
    });
    const honestPacked = deflateSync(noise);
    const honest = await list([{ name: "noise.md", data: noise, raw: honestPacked }]);
    const all = vi.spyOn(Inflate.prototype, "push");
    try {
      expect(await honest.files[0]!.read(BIG)).toEqual(noise);
      expect(all.mock.calls.every(([chunk]) => chunk.length <= INFLATE_CHUNK)).toBe(true);
      expect(all.mock.calls.length).toBe(Math.ceil(honestPacked.length / INFLATE_CHUNK));
      expect(all.mock.calls.length).toBeGreaterThan(2);
    } finally {
      all.mockRestore();
    }
  });

  it("refuses sizes past what JavaScript counts exactly, short reads, and a ZIP64 end that isn't there", async () => {
    const huge = new Uint8Array(24);
    new DataView(huge.buffer).setBigUint64(0, 2n ** 60n, true);
    expect(await refusal(list([{ name: "a.md", data: "x", size: 0xffffffff, extra: extraField(0x0001, huge) }]))).toContain("size out of range");
    const good = writeZip([{ name: "a.md", data: "hello" }]);
    // Short only on the entry's own header, so listing works and reading the entry doesn't.
    const short: ByteSource = { size: good.length, read: async (o, l) => good.subarray(o, o + l - (o === 0 && l === 30 ? 1 : 0)) };
    expect(await refusal((await readZip(short)).files[0]!.read(BIG))).toContain("couldn't read the archive");
    // A ZIP64 end record claimed by an archive too short to hold its locator.
    const tiny = new Uint8Array(22);
    new DataView(tiny.buffer).setUint32(0, 0x06054b50, true);
    new DataView(tiny.buffer).setUint16(10, 0xffff, true);
    expect(await refusal(readZip(bytesSource(tiny)))).toContain("ZIP64 record missing");
    const z64 = writeZip([{ name: "a.md", data: "x" }], { zip64End: true });
    const v = new DataView(z64.buffer);
    const end64At = Number(v.getBigUint64(z64.length - 22 - 20 + 8, true));
    v.setUint32(end64At, 0, true);
    expect(await refusal(readZip(bytesSource(z64)))).toContain("ZIP64 record missing");
  });

  it("refuses a central directory too large to be honest, before reading it", async () => {
    const good = writeZip([{ name: "a.md", data: "hello" }]);
    new DataView(good.buffer).setUint32(good.length - 10, 0x7fffffff, true);
    const source = counting(good);
    expect(await refusal(readZip(source))).toContain("central directory too large");
    expect(source.readBytes).toBe(good.length);
  });

  it("reads a deflated entry with no data at all as empty, and refuses one that claims a size", async () => {
    const l = await list([{ name: "nothing.md", data: "", raw: new Uint8Array(0) }]);
    expect(await l.files[0]!.read(BIG)).toEqual(new Uint8Array());
    const claims = await list([{ name: "claims.md", data: "", raw: new Uint8Array(0), size: 5 }]);
    expect(await refusal(claims.files[0]!.read(BIG))).toMatch(/couldn't inflate|less data/);
  });

  it("treats an entry from a non-Unix host with link-like attributes as a file", async () => {
    const l = await list([{ name: "a.md", data: "x", host: 0, external: 0o120777 << 16 }]);
    expect(l.files.map((f) => f.path)).toEqual(["a.md"]);
  });
});
