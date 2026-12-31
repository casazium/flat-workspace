import { folderDatabases, importWith, type ImportBundle, type InputFile } from "@workspace/import";
import { inlineHost } from "@workspace/import/testing/host";
import { describe, expect, it } from "vitest";
import { afterImport, FIX_MAX, FIX_NAMES, LOOK_MAX, movedBy, namedIn, renamed, withoutPages, type Fix, type Worth } from "./after.ts";
import { BATCH_PAGES, defaultChoice, planImport } from "./plan.ts";

/** What an import shows as it moves and once it's done (decision 0198), from real bundles and plans. */

const enc = (text: string) => new TextEncoder().encode(text);
const bundleOf = (files: Record<string, string>): Promise<ImportBundle> => importWith(inlineHost, Object.entries(files).map(([path, t]): InputFile => ({ path, bytes: enc(t) })));
const planOf = (bundle: ImportBundle, folders: "database" | "pages" = "database") =>
  planImport("j1", bundle, {
    databases: {
      ...Object.fromEntries(bundle.databases.map((d) => [d.id, defaultChoice(d)])),
      ...Object.fromEntries(folderDatabases(bundle).map((d) => [d.id, { title: null, columns: d.columns.map(() => "inferred" as const), as: folders }])),
    },
    destination: { workspaceId: "w1", parentId: null, scope: "workspace", afterKey: null },
  });
const after = async (files: Record<string, string>, left?: ReadonlySet<string>) => {
  const bundle = await bundleOf(files);
  return afterImport(bundle, planOf(bundle).places!, left);
};
const titles = (list: readonly { title: string }[]) => list.map((w) => w.title);
const page = (id: string, title = id) => ({ id, title, kind: "page" as const });

describe("positive", () => {
  it("picks the pages with the most in them, and says what that is", async () => {
    const { look } = await after({
      "plain.md": "# Plain\n\nWords.",
      "hub.md": "# Hub\n\n[a](plain.md) and [b](tables.md) and [c](broken.md)",
      "tables.md": "# Tables\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nThen\n\n| c | d |\n|---|---|\n| 3 | 4 |",
      "broken.md": "# Broken\n\n![gone](lost.png)",
      "stock.csv": "Name,Count\nTea,1\nCake,2\n",
    });
    expect(titles(look)).toEqual(["Broken", "Hub", "Tables", "stock"]);
    expect(look[0]!.changed).toBeGreaterThan(0);
    expect(look[1]).toMatchObject({ links: 3, tables: 0, kind: "page" });
    expect(look[2]).toMatchObject({ links: 0, tables: 2 });
    expect(look[3]).toMatchObject({ kind: "database", rows: 2, changed: 0 });
  });

  it("names what to put right by hand, with the pages it's on", async () => {
    const { fix } = await after({ "a.md": "# A\n\n![gone](lost.png)", "b.md": "# B\n\n![gone](lost.png)", "c.md": "# C\n\nFine." });
    expect(fix).toHaveLength(1);
    expect(titles(fix[0]!.pages)).toEqual(["A", "B"]);
    expect(fix[0]).toMatchObject({ files: [], more: 0, plain: expect.stringMatching(/image/i) });
  });

  it("counts pages and rows as the batches go, to the plan's own totals", async () => {
    const files = Object.fromEntries(Array.from({ length: BATCH_PAGES + 5 }, (_, i) => [`p${String(i).padStart(3, "0")}.md`, `# P${i}`]));
    const plan = planOf(await bundleOf({ ...files, "t.csv": "Name,Count\nTea,1\nCake,2\nPie,3\n" }));
    const moved = movedBy(plan.batches);
    expect(moved).toHaveLength(plan.batches.length);
    expect(moved.length).toBeGreaterThan(1);
    expect(moved[0]).toEqual({ pages: BATCH_PAGES, rows: 0, ofPages: BATCH_PAGES + 5, ofRows: 3 });
    expect(moved.at(-1)).toEqual({ pages: BATCH_PAGES + 5, rows: 3, ofPages: BATCH_PAGES + 5, ofRows: 3 });
    expect(plan.counts).toMatchObject({ pages: BATCH_PAGES + 5, rows: 3 });
  });
});

describe("negative", () => {
  it("doesn't send anyone to a page this import left as it was", async () => {
    const files = { "a.md": "# A\n\n![gone](lost.png)", "b.md": "# B" };
    const all = await after(files);
    expect(titles(all.look)).toContain("A");
    const some = await after(files, new Set(["a.md"]));
    expect(titles(some.look)).toEqual(["B"]);
    expect(some.fix).toEqual([]);
  });

  it("has nothing to mend for what only reads differently", async () => {
    // The link works, and shows the page's own title.
    const { fix } = await after({ "a.md": "# A\n\n[another name](b.md)", "b.md": "# B" });
    expect(fix).toEqual([]);
  });

  it("names no page that's gone, wherever it was named", () => {
    const worth = (id: string): Worth => ({ ...page(id), links: 1, tables: 0, changed: 0, rows: 0 });
    const fix: Fix = { label: "x", plain: null, count: 2, pages: [page("p1"), page("p2")], files: ["a.md"], more: 0 };
    const result = { counts: 1, top: [page("p1"), page("p2")], look: [worth("p1"), worth("p3")], fix: [fix] };
    const kept = withoutPages(result, new Set(["p1"]));
    expect(namedIn(kept)).toEqual(["p2", "p3", "p2"]);
    expect(kept).toMatchObject({ counts: 1, fix: [{ count: 2, files: ["a.md"] }] });
    expect(kept.look[0]).toEqual(worth("p3"));
    expect(namedIn(renamed(result, new Map([["p3", "Now"]])))).toEqual(["p3"]);
    expect(renamed(result, new Map([["p3", "Now"]])).look).toEqual([{ ...worth("p3"), title: "Now" }]);
  });
});

describe("edge cases", () => {
  it("picks nothing from nothing, and every page of a few", async () => {
    expect(afterImport(await bundleOf({}), new Map())).toEqual({ look: [], fix: [] });
    expect(titles((await after({ "a.md": "# A" })).look)).toEqual(["A"]);
    expect(titles((await after({ "a.md": "# A", "b.md": "# B", "c.md": "# C", "d.md": "# D" })).look)).toEqual(["A", "B", "C"]);
  });

  it("names at most a few pages, however many have something in them, and each once", async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}.md`, `# P${i}\n\n[x](p${(i + 1) % 12}.md) ![gone](lost.png)\n\n| a |\n|---|\n| 1 |`]));
    const { look, fix } = await after(files);
    expect(look).toHaveLength(LOOK_MAX);
    expect(new Set(look.map((w) => w.id)).size).toBe(LOOK_MAX);
    expect(fix[0]!.pages).toHaveLength(FIX_NAMES);
    expect(fix[0]!.more).toBe(12 - FIX_NAMES);
    expect(fix.length).toBeLessThanOrEqual(FIX_MAX);
  });

  it("counts a row made from a page once, as a row, and doesn't pick it out as a page", async () => {
    const files = { "Books/dune.md": "---\nauthor: Herbert\n---\n# Dune\n\n![gone](lost.png)", "Books/emma.md": "---\nauthor: Austen\n---\n# Emma\n\nText." };
    const bundle = await bundleOf(files);
    const plan = planOf(bundle);
    expect(movedBy(plan.batches).at(-1)).toMatchObject({ ofRows: 2, ofPages: plan.counts.pages });
    const { look, fix } = afterImport(bundle, plan.places!);
    expect(look).toMatchObject([{ title: "Books", kind: "database", rows: 2 }]);
    // A picture missing from a row's page is still put right there.
    expect(titles(fix.flatMap((f) => f.pages))).toEqual(["Dune"]);
  });

  it("keeps a result from before, with only its top pages or none", () => {
    expect(withoutPages({ top: [page("p1")] }, new Set(["p1"]))).toEqual({ top: [] });
    expect(withoutPages({}, new Set(["p1"]))).toEqual({});
    expect(namedIn({})).toEqual([]);
  });

  it("names a file that made no page by its path", async () => {
    // Really refused by the importer: nothing else names it once the import is done.
    const twice = await importWith(inlineHost, [{ path: "a.md", bytes: enc("# A") }, { path: "../b.md", bytes: enc("# B") }, { path: "c.md", bytes: enc("# C") }, { path: "c.md", bytes: enc("# C again") }]);
    const { fix } = afterImport(twice, planOf(twice).places!);
    expect(fix.flatMap((f) => f.files)).toContain("../b.md");
    expect(fix.map((f) => f.plain)).toEqual(expect.arrayContaining([expect.stringMatching(/exactly the same path/)]));
  });

  it("counts a row whose page alone changed, once with its cells", async () => {
    const batch = (rows: string[], ops: object[], replaces: string[]) => ({ rowRecords: rows.map((pageId) => ({ pageId })), ops, replaces: replaces.map((pageId) => ({ pageId })) }) as never;
    const patch = (id: string) => ({ table: "row_values", op: "PATCH", id, data: {} });
    expect(movedBy([batch(["r1", "r2", "r3"], [patch("r1"), patch("r2")], ["r1", "r3", "p1"])])).toEqual([{ pages: 1, rows: 3, ofPages: 1, ofRows: 3 }]);
    expect(movedBy([])).toEqual([]);
  });

  it("drops a thing to mend once the pages it was on are gone, not one in files or beyond the names", () => {
    const fix = (over: Partial<Fix>): Fix => ({ label: "x", plain: null, count: 1, pages: [page("p1")], files: [], more: 0, ...over });
    const kept = withoutPages({ fix: [fix({}), fix({ files: ["a.md"] }), fix({ more: 1 }), fix({ pages: [page("p2")] })] }, new Set(["p1"]));
    expect(kept.fix.map((f) => [f.pages.length, f.files.length, f.more])).toEqual([[0, 1, 0], [0, 0, 1], [1, 0, 0]]);
  });
});

describe("edge cases", () => {
  it("picks those with the most, not the first ones, and keeps the export's order for a tie", async () => {
    const links = (n: number) => Array.from({ length: n }, (_, i) => `[x](t${i}.md)`).join(" ");
    const files = Object.fromEntries([1, 2, 6, 3, 5, 4, 4].map((n, i) => [`p${i}.md`, `# P${i}\n\nSee ${links(n)}`]));
    const targets = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`t${i}.md`, `# x`]));
    expect((await after({ ...files, ...targets })).look.map((w) => [w.title, w.links])).toEqual([["P2", 6], ["P4", 5], ["P5", 4], ["P6", 4], ["P3", 3]]);
  });
});
