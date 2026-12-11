import { describe, expect, it } from "vitest";
import { LIMITS } from "../limits.ts";
import { pickedFiles, walkDropped, type EntryLike, type FileLike } from "./dropped.ts";

const file = (name: string, text = name, relative = ""): FileLike => Object.assign(new Blob([text]), { name, webkitRelativePath: relative });
const leaf = (name: string): EntryLike => ({ name, isFile: true, isDirectory: false, file: (ok) => ok(file(name)) });
/** A folder whose reader hands entries over in batches of `batch`, as browsers do (Chrome gives 100 at a time). */
const folder = (name: string, children: EntryLike[], batch = 2): EntryLike & { calls: number } => {
  const f = {
    name,
    isFile: false,
    isDirectory: true,
    calls: 0,
    createReader: () => {
      let at = 0;
      return {
        readEntries: (ok: (e: EntryLike[]) => void) => {
          f.calls++;
          const next = children.slice(at, at + batch);
          at += batch;
          ok(next);
        },
      };
    },
  };
  return f;
};
const paths = (d: Awaited<ReturnType<typeof walkDropped>>) => d.files.map((f) => f.path);

describe("positive", () => {
  it("walks a dropped folder through every batch, in name order", async () => {
    const root = folder("export", [leaf("c.md"), leaf("a.md"), folder("sub", [leaf("z.csv"), leaf("y.md")]), leaf("b.md"), leaf("d.md")]);
    const d = await walkDropped([root]);
    expect(paths(d)).toEqual(["export/a.md", "export/b.md", "export/c.md", "export/d.md", "export/sub/y.md", "export/sub/z.csv"]);
    // Five entries in batches of two: three full or partial batches, and one empty one that ends the loop.
    expect(root.calls).toBe(4);
    expect(d).toMatchObject({ ignored: [], truncated: false });
  });

  it("takes several dropped files and folders together", async () => {
    const d = await walkDropped([leaf("b.md"), folder("a", [leaf("x.md")])]);
    expect(paths(d)).toEqual(["a/x.md", "b.md"]);
    const reversed = await walkDropped([folder("a", [leaf("x.md")]), leaf("c.md"), leaf("b.md")]);
    expect(paths(reversed)).toEqual(["a/x.md", "b.md", "c.md"]);
  });

  it("uses a folder picker's paths, and a file picker's names", () => {
    const folderPick = pickedFiles([file("a.md", "a", "export/a.md"), file("b.md", "b", "export/sub/b.md")]);
    expect(folderPick.files.map((f) => f.path)).toEqual(["export/a.md", "export/sub/b.md"]);
    expect(pickedFiles([file("one.md"), file("two.csv")]).files.map((f) => f.path)).toEqual(["one.md", "two.csv"]);
  });
});

describe("negative", () => {
  it("ignores and lists system files and folders, and entries that are neither file nor folder", async () => {
    const d = await walkDropped([folder("export", [leaf(".DS_Store"), folder("__MACOSX", [leaf("x.md")]), leaf("._a.md"), leaf("a.md"), { name: "odd", isFile: false, isDirectory: false }])]);
    expect(paths(d)).toEqual(["export/a.md"]);
    expect(d.ignored).toEqual([
      { path: "export/.DS_Store", why: "system file" },
      { path: "export/._a.md", why: "system file" },
      { path: "export/__MACOSX", why: "system file" },
      { path: "export/odd", why: "not a file" },
    ]);
    const picked = pickedFiles([file("x.md", "x", "e/__MACOSX/x.md"), file("Thumbs.db", "t", "e/Thumbs.db"), file("ok.md", "o", "e/ok.md")]);
    expect(picked.files.map((f) => f.path)).toEqual(["e/ok.md"]);
    expect(picked.ignored.map((i) => i.path)).toEqual(["e/__MACOSX/x.md", "e/Thumbs.db"]);
  });

  it("passes on a reader's or a file's failure", async () => {
    const failingReader: EntryLike = { name: "f", isFile: false, isDirectory: true, createReader: () => ({ readEntries: (_ok, fail) => fail(new Error("no access")) }) };
    await expect(walkDropped([failingReader])).rejects.toThrow("no access");
    const failingFile: EntryLike = { name: "a.md", isFile: true, isDirectory: false, file: (_ok, fail) => fail(new Error("gone")) };
    await expect(walkDropped([failingFile])).rejects.toThrow("gone");
  });
});

describe("edge cases", () => {
  it("walks nothing, an empty folder, and a deep chain of folders without recursion", async () => {
    expect(await walkDropped([])).toEqual({ files: [], ignored: [], truncated: false });
    expect(paths(await walkDropped([folder("empty", [])]))).toEqual([]);
    let deep: EntryLike = leaf("bottom.md");
    for (let i = 0; i < 5_000; i++) deep = folder(`d${i}`, [deep]);
    const d = await walkDropped([deep]);
    expect(d.files).toHaveLength(1);
    expect(d.files[0]!.path.split("/")).toHaveLength(5_001);
  });

  it("stops one file past the importer's limit, so it can report the overflow", async () => {
    const many = Array.from({ length: LIMITS.files + 5 }, (_, i) => leaf(`p${String(i).padStart(5, "0")}.md`));
    const d = await walkDropped([folder("e", many, 100)]);
    expect(d.files).toHaveLength(LIMITS.files + 1);
    expect(d.truncated).toBe(true);
    const picked = pickedFiles(many.map((e) => file(e.name)));
    expect(picked.files).toHaveLength(LIMITS.files + 1);
    expect(picked.truncated).toBe(true);
  });
});
