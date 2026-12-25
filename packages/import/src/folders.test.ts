import { describe, expect, it } from "vitest";
import { cellText, folderDatabases, MIN_FOLDER_ROWS } from "./folders.ts";
import { importFiles } from "./node.ts";

/** Folders of Markdown pages with shared front matter as databases (M4 PR 4; decision 0063), through the real readers. */

const f = (path: string, text: string) => ({ path, bytes: new TextEncoder().encode(text) });
const md = (meta: string, body = "Body text.") => `---\n${meta}\n---\n\n${body}\n`;
const read = async (files: { path: string; bytes: Uint8Array }[]) => {
  const bundle = await importFiles(files);
  return { bundle, databases: folderDatabases(bundle) };
};

describe("positive", () => {
  it("reads a key whose values are lists as a multi-select: options in first use, each once, an empty list no cell", async () => {
    const { databases } = await read([f("A/a.md", md("tags: [x, y, x]")), f("A/b.md", md("tags:\n  - y\n  - 3")), f("A/c.md", md("tags: []"))]);
    const column = databases[0]!.columns[0]!;
    expect(column).toMatchObject({ confidence: "certain", candidates: [], property: { name: "tags", type: "multiSelect" } });
    const options = column.property.type === "multiSelect" ? column.property.options : [];
    expect(options.map((o) => o.name)).toEqual(["x", "y", "3"]);
    const id = (name: string) => options.find((o) => o.name === name)!.id;
    expect(databases[0]!.rows.map((r) => r.values[0])).toEqual([[id("x"), id("y")], [id("y"), id("3")], null]);
  });

  it("offers a folder of pages with the same keys as a database: its rows the pages, its columns the keys, typed", async () => {
    const { bundle, databases } = await read([
      f("Books/dune.md", md("title: Dune\nyear: 1965\nread: 2024-01-05\nstatus: done", "# Dune\n\nSand.")),
      f("Books/emma.md", md("title: Emma\nyear: 1815\nread: 2023-11-30\nstatus: reading")),
      f("Books/ulysses.md", md("title: Ulysses\nyear: 1922\nstatus: done")),
      f("Books/walden.md", md("title: Walden\nyear: 1854\nstatus: done")),
      f("other.md", "# Other\n"),
    ]);
    expect(databases).toHaveLength(1);
    const [db] = databases;
    const folder = bundle.pages.find((p) => p.path === "Books")!;
    expect(db).toMatchObject({ id: folder.id, path: "Books", parentId: null, name: "Books" });
    // The title only repeats each page's title, so it isn't a column.
    expect(db!.columns.map((c) => [c.property.name, c.property.type])).toEqual([
      ["year", "number"],
      ["read", "date"],
      ["status", "select"],
    ]);
    const pages = bundle.pages.filter((p) => p.parentId === folder.id);
    expect(db!.rows.map((r) => r.id)).toEqual(pages.map((p) => p.id));
    expect(db!.rows[0]).toMatchObject({ raw: ["1965", "2024-01-05", "done"], values: [1965, "2024-01-05", expect.any(String)] });
    expect(db!.rows[2]!.values[1]).toBeNull();
  });

  it("keeps a title column whose values differ from the pages' titles, and gives the same database every time", async () => {
    const files = [f("Notes/a.md", md("title: Alpha\nkind: x")), f("Notes/b.md", md("title: Beta\nkind: y"))];
    const first = await read(files);
    const second = await read([...files].reverse());
    expect(first.databases[0]!.columns.map((c) => c.property.name)).toEqual(expect.arrayContaining(["kind"]));
    expect(first.databases[0]!.sourceHash).toBe(second.databases[0]!.sourceHash);
    expect(first.databases[0]!.outputHash).toBe(second.databases[0]!.outputHash);
  });
});

describe("negative", () => {
  it.each([
    ["a list holding a map", "tags: [x, {a: 1}]"],
    ["a list item with a comma and space in it", "tags: ['x, y']"],
    ["a plain value beside the lists", "tags: x"],
  ])("keeps a key as text when one page has %s", async (_name, other) => {
    const { databases } = await read([f("A/a.md", md("tags: [x, y]")), f("A/b.md", md(other))]);
    expect(databases[0]!.columns[0]!.property.type).toBe("text");
  });

  it("keeps a key as text when every list is empty", async () => {
    const { databases } = await read([f("A/a.md", md("tags: []\nk: 1")), f("A/b.md", md("tags: []\nk: 2"))]);
    expect(databases[0]!.columns[0]!.property).toMatchObject({ name: "tags", type: "text" });
  });

  it("doesn't offer a folder where a page has no front matter, or keys are mostly not shared", async () => {
    expect((await read([f("A/a.md", md("k: 1")), f("A/b.md", "# no front matter")])).databases).toEqual([]);
    expect((await read([f("B/a.md", md("one: 1")), f("B/b.md", md("two: 2")), f("B/c.md", md("three: 3"))])).databases).toEqual([]);
    // Every page shares one key, but most keys are each page's own.
    const own = ["a", "b", "c", "d"].map((p) => f(`C/${p}.md`, md(`k: 1\n${p}1: x\n${p}2: y`)));
    expect((await read(own)).databases).toEqual([]);
  });

  it("doesn't offer a folder holding a table, an HTML page, a subfolder, or a page of its own", async () => {
    const pages = [f("A/a.md", md("k: 1")), f("A/b.md", md("k: 2"))];
    expect((await read([...pages, f("A/t.csv", "x\n1\n")])).databases).toEqual([]);
    expect((await read([...pages, f("A/c.html", "<title>C</title><p>x</p>")])).databases).toEqual([]);
    // A/sub has one page, too few to be offered itself, so neither folder is.
    expect((await read([...pages, f("A/sub/d.md", md("k: 3"))])).databases).toEqual([]);
    expect((await read([...pages, f("A/index.md", "# A\n\nAbout A.")])).databases).toEqual([]);
  });
});

describe("edge cases", () => {
  it(`needs at least ${MIN_FOLDER_ROWS} pages, and takes exactly that many`, async () => {
    expect((await read([f("A/a.md", md("k: 1"))])).databases).toEqual([]);
    expect((await read([f("A/a.md", md("k: 1")), f("A/b.md", md("k: 2"))])).databases).toHaveLength(1);
  });

  it("takes keys used by exactly half the pages as shared, reads lists as multi-selects and maps and Unicode as text", async () => {
    const { databases } = await read([
      f("Ü/a.md", md("tags: [x, y]\nwho: Zoë")),
      f("Ü/b.md", md("tags: [z]\nmeta: {a: 1}")),
    ]);
    expect(databases).toHaveLength(1);
    expect(databases[0]!.columns.map((c) => [c.property.name, c.property.type])).toEqual([
      ["tags", "multiSelect"],
      ["who", "text"],
      ["meta", "text"],
    ]);
    expect(databases[0]!.rows.map((r) => r.raw)).toEqual([
      ["x, y", "Zoë", ""],
      ["z", "", '{"a":1}'],
    ]);
  });

  it("reads a missing or empty value as no cell", () => {
    expect(cellText(undefined)).toBe("");
    expect(cellText({ value: null, raw: "~" })).toBe("");
    expect(cellText({ value: "  padded  ", raw: null })).toBe("padded");
    expect(cellText({ value: [1, null, true], raw: null })).toBe("1, , true");
  });
});

describe("percentages in front matter", () => {
  it("positive: are stored as a share of one, as in a table", async () => {
    const { databases } = await read([f("A/a.md", md("done: 40%")), f("A/b.md", md("done: 100%")), f("A/c.md", md("done:"))]);
    expect(databases[0]!.columns[0]!.property).toMatchObject({ type: "number", format: "percent" });
    expect(databases[0]!.rows.map((r) => r.values[0])).toEqual([0.4, 1, null]);
  });
});
