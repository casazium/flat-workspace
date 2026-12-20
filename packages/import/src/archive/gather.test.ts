import { crc32 as nativeCrc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { LIMITS, PROFILES, type SizeProfile } from "../limits.ts";
import { fileSource, gather, openDrop, type SourceFile } from "./gather.ts";
import { ArchiveError } from "./zip.ts";
import { writeZip } from "./zip-writer.ts";
import { because } from "../reasons.ts";

const MB = 1024 * 1024;
const enc = new TextEncoder();
const reads: string[] = [];
/** A file that records each read, and returns `size` zero bytes or the given text. */
const src = (path: string, content: string | number): SourceFile => {
  const bytes = typeof content === "string" ? enc.encode(content) : null;
  const size = bytes ? bytes.length : (content as number);
  return {
    path,
    size,
    read: async (limit) => {
      reads.push(path);
      if (size > limit) throw new ArchiveError(because("import-too-large"));
      return bytes ?? new Uint8Array(size);
    },
  };
};
/** An attachment whose bytes must never be read. */
const neverRead = (path: string, size: number): SourceFile => ({
  path,
  size,
  read: () => {
    throw new Error(`${path} was read`);
  },
});
const browser: SizeProfile = PROFILES.browser;
const shape = (g: Awaited<ReturnType<typeof gather>>) => g.input.map((f) => [f.path, f.bytes === undefined ? `unread ${f.size}` : `read ${f.bytes.length}`]);

describe("positive", () => {
  it("reads pages and tables, passes attachments on by size unread, and strips the shared root", async () => {
    reads.length = 0;
    const g = await gather([src("export/a.md", "# A"), src("export/t.csv", "x\n1\n"), neverRead("export/pic.png", 5_000)], browser);
    expect(shape(g)).toEqual([
      ["a.md", "read 3"],
      ["pic.png", "unread 5000"],
      ["t.csv", "read 4"],
    ]);
    expect(reads).toEqual(["export/a.md", "export/t.csv"]);
    expect(g.refused).toEqual([]);
  });

  it("reads attachments on a profile that reads them", async () => {
    const g = await gather([src("a.md", "a"), src("pic.png", "png")], PROFILES.node);
    expect(shape(g)).toEqual([
      ["a.md", "read 1"],
      ["pic.png", "read 3"],
    ]);
  });

  it("opens one dropped ZIP, and takes other drops as files", async () => {
    const zip = new Blob([writeZip([{ name: "x/a.md", data: "# A" }, { name: "x/s.md", data: "s", flags: 1 }, { name: "x/.DS_Store", data: "" }])]);
    const opened = await openDrop([{ path: "export.zip", file: zip }]);
    expect(opened.files.map((f) => f.path)).toEqual(["x/a.md"]);
    expect(opened.refused.map((r) => [r.path, r.reason.code])).toEqual([["x/s.md", "archive-encrypted"]]);
    expect(opened.ignored.map((i) => i.path)).toEqual(["x/.DS_Store"]);
    const loose = await openDrop([{ path: "a.md", file: new Blob(["a"]) }, { path: "inner.zip", file: zip }]);
    expect(loose.files.map((f) => [f.path, f.size])).toEqual([
      ["a.md", 1],
      ["inner.zip", zip.size],
    ]);
    expect(new TextDecoder().decode(await loose.files[0]!.read(10))).toBe("a");
  });
});

describe("negative", () => {
  it("never reads a page or table over its format's limit, from a ZIP or loose, and passes it on by size", async () => {
    const zero = new Uint8Array(LIMITS.csvBytes + 1);
    // A real ZIP of 50 MB of zeros, deflated and checksummed by Node's zlib: the writer's own JavaScript took over 20 s
    // on a CI runner under coverage.
    const zip = new Blob([writeZip([{ name: "x/big.csv", data: zero, raw: deflateRawSync(zero), crc: nativeCrc32(zero) }, { name: "x/a.md", data: "# A" }])]);
    expect(zip.size).toBeLessThan(MB);
    const opened = await openDrop([{ path: "export.zip", file: zip }]);
    const read: string[] = [];
    const g = await gather(opened.files, PROFILES.node, { onRead: (path) => read.push(path) });
    expect(shape(g)).toEqual([
      ["a.md", "read 3"],
      ["big.csv", `unread ${LIMITS.csvBytes + 1}`],
    ]);
    expect(read).toEqual(["a.md"]);
    const loose = await gather([neverRead("p.md", LIMITS.markdownBytes + 1), neverRead("p.html", LIMITS.htmlBytes + 1)], browser);
    expect(shape(loose)).toEqual([
      ["p.html", `unread ${LIMITS.htmlBytes + 1}`],
      ["p.md", `unread ${LIMITS.markdownBytes + 1}`],
    ]);
  });

  it("asks for no more than a page's format allows, so an entry that grows past it is refused", async () => {
    const limits: number[] = [];
    const lying: SourceFile = { path: "a.md", size: 10, read: async (limit) => (limits.push(limit), new Uint8Array(10)) };
    await gather([lying], PROFILES.node);
    expect(limits).toEqual([LIMITS.markdownBytes]);
  });

  it("refuses what a read refuses, naming the file, and keeps going", async () => {
    const broken: SourceFile = { path: "bad.md", size: 3, read: () => Promise.reject(new ArchiveError(because("archive-encrypted"))) };
    const odd: SourceFile = { path: "odd.md", size: 3, read: () => Promise.reject(new Error("disk went away")) };
    const g = await gather([broken, odd, src("ok.md", "fine")], browser);
    expect(g.refused.map((r) => [r.path, r.reason.code, r.reason.text])).toEqual([
      ["bad.md", "archive-encrypted", "encrypted archive entry"],
      ["odd.md", "archive-damaged", "damaged archive entry: disk went away"],
    ]);
    expect(shape(g)).toEqual([["ok.md", "read 4"]]);
  });

  it("reports a dropped file that isn't a ZIP, or is too large to read whole", async () => {
    const notZip = await openDrop([{ path: "fake.zip", file: new Blob(["not a zip"]) }]);
    expect(notZip.refused.map((r) => r.reason.code)).toEqual(["archive-not-zip"]);
    const big = fileSource("big.md", new Blob(["0123456789"]));
    await expect(big.read(9)).rejects.toMatchObject({ reason: { code: "import-too-large" } });
  });

  it("reports an archive with more entries than an import takes", async () => {
    const many = new Blob([writeZip(Array.from({ length: LIMITS.files + 1 }, (_, i) => ({ name: `p${i}.md`, data: "", method: 0 })))]);
    const opened = await openDrop([{ path: "many.zip", file: many }]);
    expect(opened.files).toHaveLength(LIMITS.files);
    expect(opened.refused.map((r) => [r.path, r.reason.code])).toEqual([["many.zip", "archive-too-many-entries"]]);
  });

  it("reports a damaged archive by its own error, and an unexpected failure as damage", async () => {
    const throwing = { size: 100, slice: () => ({ arrayBuffer: () => Promise.reject(new Error("unreadable")) }) };
    const opened = await openDrop([{ path: "x.zip", file: throwing }]);
    expect(opened.refused.map((r) => [r.reason.code, r.reason.text])).toEqual([["archive-damaged", "damaged archive entry: unreadable"]]);
  });
});

describe("edge cases", () => {
  it("reads a page exactly at its format's limit, and passes on one a byte over by size", async () => {
    const at = new Uint8Array(LIMITS.markdownBytes).fill(0x61);
    const over = new Uint8Array(LIMITS.markdownBytes + 1).fill(0x61);
    const zip = new Blob([writeZip([{ name: "x/at.md", data: at }, { name: "x/over.md", data: over }])]);
    const read: string[] = [];
    const g = await gather((await openDrop([{ path: "export.zip", file: zip }])).files, PROFILES.node, { onRead: (path) => read.push(path) });
    expect(shape(g)).toEqual([
      ["at.md", `read ${LIMITS.markdownBytes}`],
      ["over.md", `unread ${LIMITS.markdownBytes + 1}`],
    ]);
    expect(read).toEqual(["at.md"]);
  });

  it("takes an export just under 200 MB whole, and stops just over it, without reading attachments", async () => {
    const under = await gather([neverRead("big.png", 200 * MB - 10), src("a.md", "1234567890")], browser);
    expect(shape(under)).toEqual([
      ["a.md", "read 10"],
      ["big.png", `unread ${200 * MB - 10}`],
    ]);
    const over = await gather([neverRead("big.png", 200 * MB - 10), src("z.md", "12345678901")], browser);
    expect(shape(over)).toEqual([
      ["big.png", `unread ${200 * MB - 10}`],
      ["z.md", "unread 11"],
    ]);
  });

  it("never reads a single file larger than the whole profile", async () => {
    reads.length = 0;
    const g = await gather([src("huge.md", 201 * MB)], browser);
    expect(shape(g)).toEqual([["huge.md", `unread ${201 * MB}`]]);
    expect(reads).toEqual([]);
  });

  it("leaves out the file the check stopped on last time, and records each file before reading it", async () => {
    const seen: string[] = [];
    const g = await gather([src("export/a.md", "a"), src("export/crash.md", "boom"), src("export/b.md", "b")], browser, { skip: "crash.md", onRead: (p) => seen.push(p) });
    expect(g.refused.map((r) => [r.path, r.reason.code])).toEqual([["crash.md", "check-stopped-here"]]);
    expect(seen).toEqual(["a.md", "b.md"]);
    const none = await gather([src("a.md", "a")], browser, { skip: null });
    expect(none.refused).toEqual([]);
  });

  it("passes files past the count on unread, and stops listing one past it", async () => {
    reads.length = 0;
    const files = Array.from({ length: LIMITS.files + 3 }, (_, i) => src(`p${String(i).padStart(5, "0")}.md`, "x"));
    const g = await gather(files, browser);
    expect(g.input).toHaveLength(LIMITS.files + 1);
    expect(g.input.at(-1)).toEqual({ path: `p${String(LIMITS.files).padStart(5, "0")}.md`, size: 1 });
    expect(reads).toHaveLength(LIMITS.files);
  });

  it("gathers nothing from nothing, and orders by path whatever the drop order", async () => {
    expect(await gather([], browser)).toEqual({ input: [], refused: [], ignored: [] });
    const g = await gather([src("b.md", "b"), src("a.md", "a"), src("A.md", "A")], browser);
    expect(g.input.map((f) => f.path)).toEqual(["A.md", "a.md", "b.md"]);
    // The same path twice is passed on twice, for the importer to refuse both.
    const twice = await gather([src("d.md", "1"), src("d.md", "2")], browser);
    expect(twice.input.map((f) => f.path)).toEqual(["d.md", "d.md"]);
  });
});
