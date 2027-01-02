import { folderDatabases, importWith, type ImportBundle, type InputFile, type ProseMirrorJson } from "@workspace/import";
import { inlineHost } from "@workspace/import/testing/host";
import { Property, View } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { MAX_ROWS } from "../upload/databases.ts";
import { attachmentIdFor, BATCH_OPS, BATCH_PAGES, canonicalJson, defaultChoice, frontMatterTable, pageIdFor, planImport, propertyIdFor, remapDoc, rowIdFor, type Choices, type Plan } from "./plan.ts";

/** The import planner (M4 PR 2; decision 0061): ids, links, bodies, databases and batches from a bundle, deterministically. */

const enc = (text: string) => new TextEncoder().encode(text);
const file = (path: string, text: string): InputFile => ({ path, bytes: enc(text) });
const bundleOf = (...files: InputFile[]): Promise<ImportBundle> => importWith(inlineHost, files);
const DEST = { workspaceId: "w1", parentId: null, scope: "workspace" as const, afterKey: null };
const choose = (bundle: ImportBundle, over: Partial<Choices> = {}): Choices => ({
  databases: Object.fromEntries(bundle.databases.map((d) => [d.id, defaultChoice(d)])),
  destination: DEST,
  ...over,
});
const ops = (plan: Plan) => plan.batches.flatMap((b) => b.ops);
const pageOps = (plan: Plan) => ops(plan).filter((o) => o.table === "page");
const bodies = (plan: Plan) => plan.batches.flatMap((b) => b.bodies);
/** Every node of a document, depth first. */
const nodes = (doc: ProseMirrorJson): ProseMirrorJson[] => [doc, ...(doc.content ?? []).flatMap(nodes)];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1]);

describe("positive", () => {
  it("writes each page under its folder's page, parents first, with its body", async () => {
    const bundle = await bundleOf(file("Notes/a.md", "# A\n\nhello"), file("Notes/b.md", "# B"), file("top.md", "# Top"));
    const plan = planImport("j1", bundle, choose(bundle));
    const pages = pageOps(plan);
    const folder = pages.find((o) => o.data["title"] === "Notes")!;
    const a = pages.find((o) => o.data["title"] === "A")!;
    expect(folder.data["parent_id"]).toBeNull();
    expect(a.data["parent_id"]).toBe(folder.id);
    expect(pages.indexOf(folder)).toBeLessThan(pages.indexOf(a));
    expect(a.data).toMatchObject({ workspace_id: "w1", scope: "workspace", kind: "page" });
    expect(plan.counts).toEqual({ pages: 4, databases: 0, rows: 0, attachments: 0 });
    const body = bodies(plan).find((b) => b.pageId === a.id)!;
    expect(nodes(body.doc).some((n) => n.text === "hello")).toBe(true);
    // Each item is recorded for re-imports, with the hash of the body as written.
    const item = plan.batches.flatMap((b) => b.items).find((i) => i.pageId === a.id)!;
    expect(item).toMatchObject({ path: "Notes/a.md", kind: "page" });
    expect(item.bodyHash).toBe(body.hash);
  });

  it("writes links between imported pages with the ids they're written with", async () => {
    const bundle = await bundleOf(file("a.md", "[B](b.md)\n\nsee [b](b.md) here"), file("b.md", "# B"));
    const plan = planImport("j1", bundle, choose(bundle));
    const b = pageOps(plan).find((o) => o.data["title"] === "B")!;
    const a = bodies(plan).find((x) => x.pageId !== b.id)!;
    const links = nodes(a.doc).filter((n) => n.type === "pageLink" || n.type === "mention");
    expect(links.length).toBe(2);
    for (const link of links) expect(link.attrs!["pageId"] ?? link.attrs!["targetId"]).toBe(b.id);
  });

  it("links to a folder's rows by the ids they're written with", async () => {
    const row = (name: string, to: string) => file(`People/${name}.md`, `---\nrole: x\nage: 3\n---\n# ${name}\n\n[${to}](${to}.md)`);
    const bundle = await bundleOf(row("Ada", "Ben"), row("Ben", "Cy"), row("Cy", "Ada"), file("top.md", "[Ada](People/Ada.md)"));
    const folder = folderDatabases(bundle)[0]!;
    const plan = planImport("j1", bundle, choose(bundle, { databases: { [folder.id]: { ...defaultChoice(folder), as: "database" } } }));
    const rows = pageOps(plan).filter((o) => o.data["kind"] === "row").map((o) => o.id);
    expect(rows).toHaveLength(3);
    const linked = bodies(plan).flatMap((b) => nodes(b.doc)).filter((n) => n.type === "pageLink" || n.type === "mention").map((n) => (n.attrs!["pageId"] ?? n.attrs!["targetId"]) as string);
    expect(linked).toHaveLength(4);
    for (const id of linked) expect(rows).toContain(id);
  });

  it("stores each image with the first page that uses it, under the job's own id", async () => {
    const bundle = await bundleOf(file("a.md", "![pic](img/p.png)"), file("b.md", "![again](img/p.png)"), { path: "img/p.png", bytes: PNG });
    const plan = planImport("j1", bundle, choose(bundle));
    const attachments = plan.batches.flatMap((b) => b.attachments);
    expect(attachments).toHaveLength(1);
    const first = pageOps(plan).find((o) => o.data["title"] === "a")!;
    expect(attachments[0]).toMatchObject({ path: "img/p.png", pageId: first.id, name: "p.png", id: attachmentIdFor("j1", bundle.attachments[0]!.id) });
    for (const body of bodies(plan)) {
      const image = nodes(body.doc).find((n) => n.type === "image")!;
      expect(image.attrs!["attachmentId"]).toBe(attachments[0]!.id);
    }
    expect(plan.counts.attachments).toBe(1);
  });

  it("makes a database of each table: its page, properties a view and rows, with the first text column as titles", async () => {
    const bundle = await bundleOf(file("people.csv", "Name,Age,Joined\nAda,36,2026-01-02\nGrace,45,2026-03-04\n"));
    const plan = planImport("j1", bundle, choose(bundle));
    const database = pageOps(plan).find((o) => o.data["kind"] === "database")!;
    expect(database.data["title"]).toBe("people");
    const props = ops(plan).filter((o) => o.table === "database_property");
    expect(props.map((p) => (p.data["property"] as Property).name)).toEqual(["Age", "Joined"]);
    for (const p of props) expect(Property.safeParse(p.data["property"]).success).toBe(true);
    const view = ops(plan).find((o) => o.table === "database_view")!;
    expect(View.safeParse(view.data["view"]).success).toBe(true);
    const rows = pageOps(plan).filter((o) => o.data["kind"] === "row");
    expect(rows.map((r) => r.data["title"])).toEqual(["Ada", "Grace"]);
    expect(rows.every((r) => r.data["parent_id"] === database.id)).toBe(true);
    const values = ops(plan).filter((o) => o.table === "row_values");
    const age = props.find((p) => (p.data["property"] as Property).name === "Age")!.id;
    expect((values[0]!.data["cells"] as Record<string, unknown>)[age]).toBe(36);
    expect(plan.counts).toMatchObject({ databases: 1, rows: 2 });
  });

  it("writes a column as text when the member chooses, and a title column of their choosing", async () => {
    const bundle = await bundleOf(file("t.csv", "Name,Code\nAda,007\nGrace,042\n"));
    const d = bundle.databases[0]!;
    const plan = planImport("j1", bundle, choose(bundle, { databases: { [d.id]: { title: 1, columns: ["inferred", "text"] } } }));
    const rows = pageOps(plan).filter((o) => o.data["kind"] === "row");
    expect(rows.map((r) => r.data["title"])).toEqual(["007", "042"]);
    const props = ops(plan).filter((o) => o.table === "database_property");
    expect(props.map((p) => (p.data["property"] as Property).name)).toEqual(["Name"]);
  });

  it("writes a column read the way the member chose: grouped numbers with a comma for decimals, dates day first", async () => {
    const bundle = await bundleOf(file("t.csv", "Name,Price,When\nAda,\"1.234,50 €\",25/12/2024\nGrace,n/a,1/2/24\n"));
    const d = bundle.databases[0]!;
    expect(d.columns.map((c) => c.property.type)).toEqual(["text", "text", "text"]);
    const plan = planImport("j1", bundle, choose(bundle, { databases: { [d.id]: { title: 0, columns: ["inferred", "number-comma", "date-dmy"] } } }));
    const props = ops(plan).filter((o) => o.table === "database_property").map((p) => p.data["property"] as Property);
    expect(props.map((p) => [p.name, p.type])).toEqual([
      ["Price", "number"],
      ["When", "date"],
    ]);
    expect(props[0]).toMatchObject({ format: "plain" });
    const cells = ops(plan)
      .filter((o) => o.table === "row_values")
      .map((o) => Object.values(o.data["cells"] as object));
    expect(cells).toEqual([[1234.5, "2024-12-25"], ["2024-02-01"]]);
  });

  it("gives a table's rows ids that sort as the rows do, whatever batch they're in, and the same for a row's page and its cells", async () => {
    const names = Array.from({ length: BATCH_OPS + 1 }, (_, i) => `r${i}`);
    const bundle = await bundleOf(file("t.csv", `n,v\n${names.map((n, i) => `${n},${i}`).join("\n")}\n`));
    const plan = planImport("j1", bundle, choose(bundle));
    const rows = pageOps(plan).filter((o) => o.data["kind"] === "row");
    expect(rows.map((o) => o.data["title"])).toEqual(names);
    expect(plan.batches.filter((b) => b.rows > 0).length).toBeGreaterThan(2);
    const ids = rows.map((o) => o.id);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(names.length);
    expect(ops(plan).filter((o) => o.table === "row_values").map((o) => o.id)).toEqual(ids);
    expect(plan.batches.flatMap((b) => b.rowRecords).map((r) => r.pageId)).toEqual(ids);
  });

  it("lists the pages and databases it puts straight under the destination, for the result's links", async () => {
    const bundle = await bundleOf(file("Notes/a.md", "# A"), file("top.md", "# Top"), file("t.csv", "x\n1\n"), file("Notes/n.csv", "y\n2\n"));
    const plan = planImport("j1", bundle, choose(bundle));
    expect(plan.top.map((m) => [m.title, m.kind])).toEqual([
      ["Notes", "page"],
      ["Top", "page"],
      ["t", "database"],
    ]);
    expect(plan.top.every((m) => pageOps(plan).some((o) => o.id === m.id && o.data["parent_id"] === null))).toBe(true);
  });

  it("keeps front matter as a two-column table at the top of the page", async () => {
    const bundle = await bundleOf(file("a.md", "---\nowner: Ada\ntags: [x, y]\n---\n# Body"));
    const doc = bodies(planImport("j1", bundle, choose(bundle)))[0]!.doc;
    const table = doc.content![0]!;
    expect(table.type).toBe("table");
    const text = nodes(table).flatMap((n) => (n.text === undefined ? [] : [n.text]));
    expect(text).toEqual(expect.arrayContaining(["Property", "Value", "owner", "Ada", "tags"]));
  });

  it("puts the import's top-level pages after what the destination holds, in the destination's section", async () => {
    const bundle = await bundleOf(file("a.md", "a"), file("b.md", "b"));
    const plan = planImport("j1", bundle, choose(bundle, { destination: { workspaceId: "w1", parentId: "pParent", scope: "private", afterKey: "a5" } }));
    const pages = pageOps(plan);
    for (const p of pages) expect(p.data).toMatchObject({ parent_id: "pParent", scope: "private" });
    const keys = pages.map((p) => String(p.data["sort_key"]));
    expect(keys.every((k) => k > "a5")).toBe(true);
    expect([...keys].sort()).toEqual(keys);
  });
});

describe("negative", () => {
  it("leaves out a database past the row cap, and one the member didn't choose, saying why", async () => {
    const bundle = await bundleOf(file("a.csv", "x\n1\n"), file("b.csv", "y\n2\n"));
    const [a, b] = bundle.databases;
    const big: ImportBundle = { ...bundle, databases: [{ ...a!, rows: Array.from({ length: MAX_ROWS + 1 }, (_, i) => ({ id: `r${i}`, raw: ["1"], values: [1] })) }, b!] };
    const plan = planImport("j1", big, { databases: { [a!.id]: defaultChoice(a!) }, destination: DEST });
    expect(plan.counts.databases).toBe(0);
    expect(plan.left).toEqual([
      { path: "a.csv", what: "database", why: `it has ${MAX_ROWS + 1} rows; a database holds at most ${MAX_ROWS}` },
      { path: "b.csv", what: "database", why: "it wasn't chosen" },
    ]);
  });

  it("turns a link to a database that isn't written into text, never a link to nothing", async () => {
    const bundle = await bundleOf(file("a.md", "[t](t.csv)"), file("t.csv", "x\n1\n"));
    const plan = planImport("j1", bundle, { databases: {}, destination: DEST });
    const doc = bodies(plan)[0]!.doc;
    expect(nodes(doc).some((n) => n.type === "pageLink" || n.type === "mention")).toBe(false);
    expect(nodes(doc).some((n) => n.text?.includes("wasn't imported"))).toBe(true);
  });

  it("lists an attachment no page uses instead of storing it", async () => {
    const bundle = await bundleOf(file("a.md", "text"), { path: "stray.png", bytes: PNG });
    const plan = planImport("j1", bundle, choose(bundle));
    expect(plan.batches.flatMap((b) => b.attachments)).toEqual([]);
    expect(plan.left).toEqual([{ path: "stray.png", what: "attachment", why: "no imported page uses it" }]);
  });

  it("replaces a reference to an attachment the bundle doesn't have", () => {
    const used = new Set<string>();
    const doc = remapDoc({ type: "doc", content: [{ type: "image", attrs: { id: "i", attachmentId: "att_gone" } }] }, { page: () => undefined, attachment: () => undefined }, used);
    expect(doc.content![0]!.type).toBe("paragraph");
    expect(used.size).toBe(0);
  });
});

describe("edge cases", () => {
  it("refuses to write a reading a cell doesn't fit, as when the bundle isn't the one the member saw", async () => {
    const bundle = await bundleOf(file("t.csv", "Name,Price\nAda,lots\n"));
    const d = bundle.databases[0]!;
    expect(() => planImport("j1", bundle, choose(bundle, { databases: { [d.id]: { title: 0, columns: ["inferred", "number"] } } }))).toThrow(/row 1 doesn't fit the reading chosen for column 2/);
  });

  it("writes text read as text cut to what a cell holds, and an empty cell as no value", async () => {
    const long = "é".repeat(20_000);
    const bundle = await bundleOf(file("t.csv", `Name,Note\nAda,${long}\nGrace,\n`));
    const d = bundle.databases[0]!;
    const plan = planImport("j1", bundle, choose(bundle, { databases: { [d.id]: { title: null, columns: ["text", "text"] } } }));
    const cells = ops(plan)
      .filter((o) => o.table === "row_values")
      .map((o) => Object.values(o.data["cells"] as Record<string, string>));
    expect(cells[0]![1]!.length).toBeLessThan(long.length);
    expect(cells[1]).toEqual(["Grace"]);
  });

  it("is deterministic for a job, and different for another job", async () => {
    const bundle = await bundleOf(file("a.md", "[b](b.md)"), file("b.md", "b"), file("t.csv", "n,v\nx,1\n"));
    const one = planImport("j1", bundle, choose(bundle));
    expect(planImport("j1", bundle, choose(bundle))).toEqual(one);
    const two = planImport("j2", bundle, choose(bundle));
    const ids = (p: Plan) => new Set(ops(p).map((o) => o.id));
    for (const id of ids(two)) expect(ids(one).has(id)).toBe(false);
    expect(pageIdFor("j1", "x")).not.toBe(pageIdFor("j2", "x"));
    expect(propertyIdFor("j1", "x")).toMatch(/^p_[A-Za-z0-9_-]{22}$/);
    // The same operation hashes the same: a resent batch is a retry the ledger recognizes.
    expect(ops(one).map((o) => o.hash)).toEqual(ops(planImport("j1", bundle, choose(bundle))).map((o) => o.hash));
  });

  it("makes a row's id as long as a page's, in order up to the most rows a table holds and past it", () => {
    const places = [0, 1, 9, 10, 99, 100, 9_999, 10_000, 49_999, 50_000, 999_999];
    const ids = places.map((n) => rowIdFor("j1", "d", n));
    for (const id of ids) expect(id).toMatch(/^p[A-Za-z0-9_-]{22}$/);
    expect([...ids].sort()).toEqual(ids);
    expect(pageIdFor("j1", "x")).toHaveLength(ids[0]!.length);
    // Past six digits they're longer, and still each its own.
    expect(rowIdFor("j1", "d", 1_000_000)).toMatch(/^p[A-Za-z0-9_-]{23}$/);
  });

  it("gives two tables of an import, and two imports of a table, rows of their own, even when the rows are the same", async () => {
    const bundle = await bundleOf(file("a.csv", "n\nx\nx\n"), file("b.csv", "n\nx\nx\n"));
    const rowIds = (job: string) => pageOps(planImport(job, bundle, choose(bundle))).filter((o) => o.data["kind"] === "row").map((o) => o.id);
    const all = [...rowIds("j1"), ...rowIds("j2")];
    expect(all).toHaveLength(8);
    expect(new Set(all).size).toBe(8);
    // Each table of each import has a beginning of its own, so its rows are kept together.
    expect(new Set(all.map((id) => id.slice(0, 9))).size).toBe(4);
  });

  it("doesn't let one row's id give away the next one's", () => {
    const [a, b] = [rowIdFor("j1", "d", 0), rowIdFor("j1", "d", 1)];
    expect(a.slice(0, 9)).toBe(b.slice(0, 9));
    expect(a.slice(15)).not.toBe(b.slice(15));
    expect(rowIdFor("j1", "d", 0)).toBe(a);
    // Nor does the same place in another table, or another import.
    const ends = [a, rowIdFor("j1", "e", 0), rowIdFor("j2", "d", 0)].map((id) => id.slice(15));
    expect(new Set(ends).size).toBe(3);
  });

  it("plans nothing for an empty bundle", () => {
    const plan = planImport("j1", { readerVersion: "3", pages: [], databases: [], attachments: [], report: { items: [] } }, { databases: {}, destination: DEST });
    expect(plan).toEqual({ batches: [], left: [], counts: { pages: 0, databases: 0, rows: 0, attachments: 0 }, changes: { unchanged: 0, pages: 0, rows: 0 }, top: [], places: new Map() });
  });

  it("splits pages and rows into batches no larger than the limits, a row's page before its values", async () => {
    const md = Array.from({ length: BATCH_PAGES + 1 }, (_, i) => file(`p${String(i).padStart(3, "0")}.md`, `page ${i}`));
    const csv = file("t.csv", `n\n${Array.from({ length: BATCH_OPS }, (_, i) => `r${i}`).join("\n")}\n`);
    const bundle = await bundleOf(...md, csv);
    const plan = planImport("j1", bundle, choose(bundle));
    for (const batch of plan.batches) {
      expect(batch.ops.length).toBeLessThanOrEqual(BATCH_OPS);
      expect(batch.bodies.length).toBeLessThanOrEqual(BATCH_PAGES);
      const firstValues = batch.ops.findIndex((o) => o.table === "row_values");
      if (firstValues !== -1) expect(batch.ops.slice(firstValues).every((o) => o.table === "row_values")).toBe(true);
    }
    expect(plan.batches[0]!.bodies).toHaveLength(BATCH_PAGES);
    expect(plan.counts.rows).toBe(BATCH_OPS);
    expect(plan.batches.reduce((n, b) => n + b.rows, 0)).toBe(BATCH_OPS);
  });

  it("keeps a page with nothing but Unicode, and very long titles cut to what a page holds", async () => {
    const title = "é".repeat(3_000);
    const bundle = await bundleOf(file("ü/日本.md", `# ${title}\n\n👍🏽`));
    const plan = planImport("j1", bundle, choose(bundle));
    const page = pageOps(plan).find((o) => o.data["kind"] === "page" && o.data["title"] !== "ü")!;
    expect(String(page.data["title"]).length).toBe(2_000);
    expect(nodes(bodies(plan).find((b) => b.pageId === page.id)!.doc).some((n) => n.text === "👍🏽")).toBe(true);
  });

  it("has no front matter table for a page without front matter, and keeps values that aren't text", () => {
    expect(frontMatterTable({ properties: {} })).toBeNull();
    const table = frontMatterTable({ properties: { n: { value: 3, raw: null }, list: { value: [1, 2], raw: null }, empty: { value: "", raw: null } } })!;
    const text = nodes(table).flatMap((n) => (n.text === undefined ? [] : [n.text]));
    expect(text).toEqual(expect.arrayContaining(["3", "[1,2]"]));
  });

  it("hashes bodies by content, whatever order their keys are in", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: null }] })).toBe(canonicalJson({ a: [{ c: null, d: 2 }], b: 1 }));
    expect(canonicalJson(undefined)).toBe("null");
  });

  it("takes a database with no text column: rows have no title, and every column is a property", async () => {
    const bundle = await bundleOf(file("n.csv", "a,b\n1,2\n3,4\n"));
    const plan = planImport("j1", bundle, choose(bundle));
    expect(pageOps(plan).filter((o) => o.data["kind"] === "row").map((r) => r.data["title"])).toEqual(["", ""]);
    expect(ops(plan).filter((o) => o.table === "database_property")).toHaveLength(2);
  });
});
