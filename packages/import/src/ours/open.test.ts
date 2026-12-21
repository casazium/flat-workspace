import { FORMAT, MANIFEST, writeWorkspace } from "@workspace/export/workspace";
import { goldenWorkspace, memorySink, memorySource } from "@workspace/export/workspace/testing";
import { describe, expect, it } from "vitest";
import { writeZip } from "../archive/zip-writer.ts";
import { LIMITS } from "../limits.ts";
import { openExport } from "./open.ts";
import { ExportFormatError, readWorkspaceExport } from "./read.ts";

/** Telling a whole-workspace export from any other upload (docs/design/workspace-export.md, "Importing it back"). */

const w = await goldenWorkspace();
const sink = memorySink(w.bytes);
await writeWorkspace(memorySource(w), sink);
const GOLDEN = sink.files;

const blob = (bytes: Uint8Array) => new Blob([bytes]);
const text = (s: string) => new TextEncoder().encode(s);
const asFolder = (files: ReadonlyMap<string, Uint8Array>, top = "Golden/") => [...files].map(([path, bytes]) => ({ path: top + path, file: blob(bytes) }));
const asZip = (files: ReadonlyMap<string, Uint8Array>, top = "Golden/") => [{ path: "golden.zip", file: blob(writeZip([...files].map(([name, data]) => ({ name: top + name, data })))) }];

describe("positive", () => {
  it("opens an export uploaded as a folder or a ZIP, under one folder or none, the same way", async () => {
    for (const drop of [asFolder(GOLDEN), asFolder(GOLDEN, ""), asZip(GOLDEN), asZip(GOLDEN, "")]) {
      const archive = (await openExport(drop))!;
      expect(archive.paths).toContain(MANIFEST);
      const read = await readWorkspaceExport(archive);
      expect(read.pages.length).toBeGreaterThan(5);
      expect(read.files.length).toBe(3);
      expect(archive.size(MANIFEST)).toBe(GOLDEN.get(MANIFEST)!.length);
    }
  });
});

describe("negative", () => {
  it("is null for an upload with no workspace.yaml, or one of another kind, or one that isn't YAML", async () => {
    expect(await openExport([{ path: "Notes/a.md", file: blob(text("# A")) }])).toBeNull();
    for (const manifest of ["format: something-else\n", "- a list\n", "just text", ": : :\n\t-", "a: &x 1\nb: *x\n", "format: &f flat-workspace-export\nagain: *f\n"]) {
      expect(await openExport([{ path: "N/workspace.yaml", file: blob(text(manifest)) }, { path: "N/a.md", file: blob(text("# A")) }])).toBeNull();
    }
    expect(await openExport([{ path: "N/workspace.yaml", file: blob(new Uint8Array([0xff, 0xfe, 0x00])) }])).toBeNull();
  });

  it("opens an export it can't read, so reading it says why, and refuses to read a file that isn't there", async () => {
    const broken = new Map(GOLDEN);
    broken.set(MANIFEST, text(`format: ${FORMAT}\nversion: 99\n`));
    const archive = (await openExport(asFolder(broken)))!;
    expect(archive).not.toBeNull();
    await expect(readWorkspaceExport(archive)).rejects.toThrow(ExportFormatError);
    await expect(archive.read("missing.md")).rejects.toThrow("missing.md isn't in the upload");
    expect(archive.size("missing.md")).toBe(0);
  });
});

describe("edge cases", () => {
  it("opens a zipped export of more files than loose files may be, whose workspace.yaml is its last entry", async () => {
    const many = Array.from({ length: LIMITS.files + 1 }, (_, i) => ({ name: `Golden/_files/x/${i}.txt`, data: text("x"), method: 0 }));
    const rest = [...GOLDEN].filter(([path]) => path !== MANIFEST).map(([name, data]) => ({ name: `Golden/${name}`, data }));
    const zip = writeZip([...many, ...rest, { name: `Golden/${MANIFEST}`, data: GOLDEN.get(MANIFEST)! }]);
    const archive = (await openExport([{ path: "golden.zip", file: blob(zip) }]))!;
    expect(archive.paths.length).toBe(many.length + GOLDEN.size);
    expect((await readWorkspaceExport(archive)).files.length).toBe(3);
  });

  it("doesn't read a workspace.yaml past 1 MiB, and keeps the first of two files at one path", async () => {
    const big = new Uint8Array(1024 * 1024 + 1).fill(0x20);
    big.set(text(`format: ${FORMAT}\n`));
    expect(await openExport([{ path: "N/workspace.yaml", file: blob(big) }])).toBeNull();
    const twice = [...asFolder(GOLDEN), { path: "Golden/./workspace.yaml", file: blob(text("format: other\n")) }];
    const archive = (await openExport(twice))!;
    expect(new TextDecoder().decode(await archive.read(MANIFEST))).toBe(new TextDecoder().decode(GOLDEN.get(MANIFEST)));
  });

  it("is null for an empty upload and for a damaged ZIP", async () => {
    expect(await openExport([])).toBeNull();
    expect(await openExport([{ path: "x.zip", file: blob(text("not a zip")) }])).toBeNull();
  });
});
