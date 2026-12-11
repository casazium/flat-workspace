import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits.ts";
import { importFiles } from "./node.ts";
import { because } from "./reasons.ts";
import type { ImportBundle } from "./types.ts";

/** The importer's options for hosts (import-check plan, section 3): unread files, profile limits, refusals, onParse. */
const enc = new TextEncoder();
const f = (path: string, text: string) => ({ path, bytes: enc.encode(text) });
const fileItems = (b: ImportBundle, file: string, construct = "file") => b.report.items.filter((i) => i.file === file && i.construct === construct).map((i) => `${i.outcome} ${i.code}`);
const reasons = (b: ImportBundle, file: string) => b.report.items.filter((i) => i.file === file).map((i) => i.reason ?? "");

describe("positive", () => {
  it("keeps an attachment counted by size alone, with no content hash", async () => {
    const b = await importFiles([f("a.md", "![logo](logo.png)"), { path: "logo.png", size: 12_345 }], { workers: 1 });
    expect(b.attachments).toEqual([expect.objectContaining({ path: "logo.png", bytes: 12_345, contentHash: null })]);
    expect(JSON.stringify(b.pages[0]!.doc)).toContain(b.attachments[0]!.id);
    const read = await importFiles([f("logo.png", "png")], { workers: 1 });
    expect(read.attachments[0]!.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reports files the host refused, with their reasons, beside the rest", async () => {
    const b = await importFiles([f("ok.md", "fine")], { workers: 1, refused: [{ path: "locked.md", reason: because("archive-encrypted") }] });
    expect(fileItems(b, "locked.md")).toEqual(["skipped archive-encrypted"]);
    expect(b.pages.map((p) => p.path)).toEqual(["ok.md"]);
  });

  it("calls onParse as each page or table starts, and never for attachments", async () => {
    const started: string[] = [];
    await importFiles([f("b.md", "b"), f("a.csv", "x\n1\n"), f("pic.png", "p")], { workers: 1, onParse: (p) => started.push(p) });
    expect(started).toEqual(["a.csv", "b.md"]);
  });
});

describe("negative", () => {
  it("refuses a page or table that wasn't read, as too large", async () => {
    const b = await importFiles([{ path: "big.md", size: 10 }, { path: "big.csv", size: 10 }], { workers: 1 });
    expect(fileItems(b, "big.md")).toEqual(["skipped import-too-large"]);
    expect(fileItems(b, "big.csv")).toEqual(["skipped import-too-large"]);
    expect(b.pages).toEqual([]);
  });

  it("holds a profile's lower total, counting unread sizes, and can't raise the limit", async () => {
    const lower = await importFiles([{ path: "a.png", size: 60 }, f("b.md", "0123456789"), { path: "c.png", size: 31 }], { workers: 1, totalBytes: 100 });
    expect(lower.attachments.map((a) => a.path)).toEqual(["a.png"]);
    expect(fileItems(lower, "c.png")).toEqual(["skipped import-too-large"]);
    expect(lower.pages.map((p) => p.path)).toEqual(["b.md"]);
    const higher = await importFiles([{ path: "huge.png", size: LIMITS.totalBytes + 1 }], { workers: 1, totalBytes: LIMITS.totalBytes * 2 });
    expect(fileItems(higher, "huge.png")).toEqual(["skipped import-too-large"]);
  });

  it("holds a profile's lower output budget", async () => {
    // Each 250 KB page costs a little under 500 KB parsed (measured), so one fits in 600 KB and two don't.
    const page = "word ".repeat(50_000);
    const b = await importFiles([f("a.md", page), f("b.md", page)], { workers: 1, outputBytes: 600 * 1024 });
    expect(reasons(b, "b.md")).toEqual(["import output is too large; too large to keep as text"]);
    expect(reasons(b, "a.md")).not.toContain("import output is too large; too large to keep as text");
    const roomy = await importFiles([f("a.md", page), f("b.md", page)], { workers: 1, outputBytes: LIMITS.importOutputCost * 2 });
    expect(reasons(roomy, "b.md")).not.toContain("import output is too large; too large to keep as text");
  });
});

describe("edge cases", () => {
  it("refuses duplicates whether read or not, in an order that doesn't depend on the input's", async () => {
    const one = await importFiles([{ path: "d.png", size: 5 }, f("d.png", "abc"), f("d.png", "abd")], { workers: 1 });
    const two = await importFiles([f("d.png", "abd"), f("d.png", "abc"), { path: "d.png", size: 5 }], { workers: 1 });
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
    expect(fileItems(one, "d.png", "path")).toEqual(["skipped path-duplicate", "skipped path-duplicate", "skipped path-duplicate"]);
    expect(one.attachments).toEqual([]);
    const unread = await importFiles([{ path: "u.png", size: 5 }, { path: "u.png", size: 5 }], { workers: 1 });
    expect(fileItems(unread, "u.png", "path")).toEqual(["skipped path-duplicate", "skipped path-duplicate"]);
  });

  it("keeps an unread attachment of size zero, and a refusal whose path needs cleaning", async () => {
    const b = await importFiles([{ path: "empty.png", size: 0 }], { workers: 1, refused: [{ path: "bad\u0000name.md", reason: because("archive-link") }] });
    expect(b.attachments.map((a) => [a.path, a.bytes])).toEqual([["empty.png", 0]]);
    expect(b.report.items.some((i) => i.file === "bad�name.md" && i.code === "archive-link")).toBe(true);
  });

  it("takes a total of exactly the limit, and refuses one byte more", async () => {
    const exact = await importFiles([{ path: "a.png", size: 100 }], { workers: 1, totalBytes: 100 });
    expect(exact.attachments).toHaveLength(1);
    const over = await importFiles([{ path: "a.png", size: 101 }], { workers: 1, totalBytes: 100 });
    expect(over.attachments).toHaveLength(0);
  });
});
