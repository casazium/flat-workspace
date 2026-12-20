import { describe, expect, it } from "vitest";
import type { ExportPage } from "./format.ts";
import { cutBytes, DEEP_DIR, filePath, href, MAX_PATH_CHARS, NAME_BYTES, placePages, relative, safeName } from "./names.ts";

/** File names from titles (docs/design/workspace-export.md, "The layout"): safe everywhere, short, unique, mirroring the tree. */

const T = "2026-12-01T00:00:00.000Z";
const page = (id: string, title: string, parentId: string | null = null, kind: ExportPage["kind"] = "page", sortKey = "a0"): ExportPage => ({ id, parentId, kind, title, icon: null, sortKey, private: false, createdAt: T, updatedAt: T });
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("positive", () => {
  it("makes a leaf page a file, a page with pages a folder with index.md, and a database a folder of its own files", () => {
    const places = placePages([page("a", "Plans"), page("b", "Q1", "a"), page("d", "Tasks", null, "database", "a1"), page("r", "Row", "d", "row")]);
    expect(places.get("a")).toEqual({ file: "Plans/index.md", dir: "Plans", csv: null, schema: null });
    expect(places.get("b")).toEqual({ file: "Plans/Q1.md", dir: null, csv: null, schema: null });
    expect(places.get("d")).toEqual({ file: null, dir: "Tasks", csv: "Tasks/Tasks.csv", schema: "Tasks/Tasks.schema.yaml" });
    expect(places.get("r")!.file).toBe("Tasks/Row.md");
  });

  it("links from one file to another relatively, encoded so nothing in the address is syntax", () => {
    expect(relative("Plans/Q1.md", "Plans/index.md")).toBe("index.md");
    expect(relative("Plans/Q1.md", "Tasks/Tasks.csv")).toBe("../Tasks/Tasks.csv");
    expect(relative("Top.md", "Plans/A/B.md")).toBe("Plans/A/B.md");
    expect(relative("A/B/C.md", "A/D.md")).toBe("../D.md");
    expect(href("../My (old) notes/a b.md")).toBe("../My%20%28old%29%20notes/a%20b.md");
  });

  it("files an attachment under its hash and its own name", () => {
    expect(filePath("ab12", "Report (final).PDF")).toBe("_files/ab/ab12/Report (final).PDF");
    expect(filePath("ab12", "no-extension")).toBe("_files/ab/ab12/no-extension");
  });
});

describe("negative", () => {
  it("replaces what no common file system takes, and what an importer would decode", () => {
    expect(safeName('a/b\\c:d*e?f"g<h>i|j%k')).toBe("a_b_c_d_e_f_g_h_i_j_k");
    expect(safeName("tab\there\u0000nul")).toBe("tab_here_nul");
    expect(safeName("many   spaces\u00a0here")).toBe("many spaces here");
    expect(safeName("..hidden")).toBe("_.hidden");
    expect(safeName("trailing dots...  ")).toBe("trailing dots");
  });

  it("gives Windows' reserved names, and a leaf named like a folder's own page, another name", () => {
    for (const name of ["CON", "nul", "Com1", "LPT9", "aux"]) expect(safeName(name)).toBe(`${name} (page)`);
    expect(safeName("console")).toBe("console");
    const places = placePages([page("f", "Folder"), page("i", "index", "f"), page("r", "README", "f", "page", "a1"), page("x", "index")]);
    expect(places.get("i")!.file).toBe("Folder/index (page).md");
    expect(places.get("r")!.file).toBe("Folder/README (page).md");
    expect(places.get("x")!.file).toBe("index (page).md");
  });

  it("never names a page like the export's own folders, however they're cased", () => {
    const places = placePages([page("a", "_exact"), page("b", "_FILES", null, "page", "a1"), page("c", "_deep", null, "page", "a2"), page("d", "workspace.yaml", null, "page", "a3")]);
    expect(places.get("a")!.file).toBe("_exact (2).md");
    expect(places.get("b")!.file).toBe("_FILES (2).md");
    expect(places.get("c")!.file).toBe("_deep (2).md");
    expect(places.get("d")!.file).toBe("workspace.yaml (2).md");
  });
});

describe("edge cases", () => {
  it("never leaves a name empty", () => {
    for (const title of ["", "   ", "...", "\u0000"]) expect(safeName(title)).not.toBe("");
    expect(safeName("")).toBe("Untitled");
  });

  it("cuts long names to their bytes at a whole character, never inside one", () => {
    expect(cutBytes("ab", 1)).toBe("a");
    expect(cutBytes("é", 1)).toBe("");
    expect(cutBytes("🚀🚀", 5)).toBe("🚀");
    const long = safeName("🚀".repeat(40));
    expect(bytes(long)).toBeLessThanOrEqual(NAME_BYTES);
    expect(long).toBe("🚀".repeat(15));
    expect(safeName("x".repeat(500)).length).toBe(NAME_BYTES);
  });

  it("tells siblings apart however a file system compares them: case and Unicode form", () => {
    const places = placePages([page("a", "Notes"), page("b", "notes", null, "page", "a1"), page("c", "NOTES", null, "page", "a2"), page("d", "Caf\u00e9", null, "page", "a3"), page("e", "Cafe\u0301", null, "page", "a4")]);
    expect([..."abcde"].map((id) => places.get(id)!.file)).toEqual(["Notes.md", "notes (2).md", "NOTES (3).md", "Café.md", "Café (2).md"]);
  });

  it("gives the later of two siblings the suffix, by sort key, whatever order they come in", () => {
    const one = placePages([page("x", "Same", null, "page", "b0"), page("y", "Same", null, "page", "a0")]);
    const two = placePages([page("y", "Same", null, "page", "a0"), page("x", "Same", null, "page", "b0")]);
    expect(one).toEqual(two);
    expect(one.get("y")!.file).toBe("Same.md");
  });

  it("continues a branch too deep or too long under _deep, by id so it can't collide", () => {
    const pages = [page("p0", "x".repeat(60))];
    for (let i = 1; i < 30; i += 1) pages.push(page(`p${i}`, "x".repeat(60), `p${i - 1}`));
    const places = placePages(pages);
    const all = [...places.values()].map((p) => p.file ?? p.dir!);
    expect(all.every((path) => path.length <= MAX_PATH_CHARS + 70 && path.split("/").length <= 64)).toBe(true);
    expect(all.some((path) => path.startsWith(`${DEEP_DIR}/`))).toBe(true);
    const deep = Array.from({ length: 80 }, (_, i) => page(`q${i}`, "L", i === 0 ? null : `q${i - 1}`));
    expect([...placePages(deep).values()].every((p) => (p.file ?? p.dir!).split("/").length <= 64)).toBe(true);
  });

  it("places pages in a loop of parents, and a page that is its own parent, at the top", () => {
    const places = placePages([page("a", "A", "b"), page("b", "B", "a"), page("c", "C", "c")]);
    expect(places.size).toBe(3);
    expect(places.get("c")!.file).toBe("C.md");
  });

  it("never gives a file and a folder the same path, nor a folder a database's own file's name or index.md", () => {
    const all = (places: Map<string, { file: string | null; dir: string | null; csv: string | null; schema: string | null }>) => [...places.values()].flatMap((p) => [p.file, p.dir, p.csv, p.schema]).filter((x): x is string => x !== null);
    const cases = [
      [page("a", "Foo"), page("b", "Foo.md", null, "page", "a1"), page("b1", "Kid", "b")],
      [page("d", "DB", null, "database"), page("r", "DB.csv", "d", "row"), page("r1", "Kid", "r"), page("s", "DB.schema.yaml", "d", "row", "a1"), page("s1", "Kid", "s")],
      [page("f", "F"), page("i", "index.md", "f"), page("i1", "Kid", "i")],
      [page("x", "Foo.md"), page("y", "foo.MD", null, "page", "a1"), page("y1", "Kid", "y")],
    ];
    for (const pages of cases) {
      const paths = all(placePages(pages)).map((p) => p.toLowerCase());
      // No path is another's, and no file's path is a folder that something sits under.
      expect(new Set(paths).size).toBe(paths.length);
      const files = all(placePages(pages)).filter((p) => /\.(md|csv|yaml)$/.test(p) && !p.endsWith("/index.md")).map((p) => p.toLowerCase());
      for (const file of files) expect(paths.filter((q) => q.startsWith(`${file}/`))).toEqual([]);
    }
    const db = placePages(cases[1]!);
    expect(db.get("r")!.dir).toBe("DB/DB.csv (2)");
    expect(placePages(cases[2]!).get("i")!.dir).toBe("F/index.md (2)");
    // A leaf named like the database's schema file is no clash: its file ends in .md.
    expect(placePages([page("d", "Tasks", null, "database"), page("r", "Tasks.schema", "d", "row")]).get("r")!.file).toBe("Tasks/Tasks.schema.md");
  });

  it("treats a Windows device name with an extension as the device, and folds case as file systems do", () => {
    expect(safeName("CON.txt")).toBe("CON (page).txt");
    expect(safeName("nul .tar.gz")).toBe("nul (page).tar.gz");
    expect(filePath("ab12", "nul.tar.gz")).toBe("_files/ab/ab12/nul (page).tar.gz");
    const places = placePages([page("a", "ΑΣ"), page("b", "ας", null, "page", "a1")]);
    expect(places.get("b")!.file).toBe("ας (2).md");
  });
});
