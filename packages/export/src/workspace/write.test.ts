import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { titlePropertyId } from "@workspace/schema/title";
import { cellTexts, storedText } from "./values.ts";
import { MANIFEST, type ExportDatabase, type ExportPage } from "./format.ts";
import { aid, goldenWorkspace, growth, memorySink, memorySource, pid, type Workspace } from "./testing.ts";
import { keepExported, writeWorkspace } from "./write.ts";
import { placePages } from "./names.ts";

/**
 * The whole-workspace export's writer (docs/design/workspace-export.md): what people read is right, and nothing outside
 * what the exporter may see is ever written, by title, text, value or file.
 */

const dec = new TextDecoder("utf-8", { ignoreBOM: true });

async function write(w?: Workspace, shardBytes?: number) {
  const workspace = w ?? (await goldenWorkspace());
  const sink = memorySink(workspace.bytes);
  const result = await writeWorkspace(memorySource(workspace), sink, shardBytes === undefined ? {} : { shardBytes });
  const text = (path: string) => dec.decode(sink.files.get(path)!);
  /** Every file inflated to text, to search: nothing is compressed here, so a search can't miss. */
  const all = [...sink.files.values()].map((b) => dec.decode(b)).join("\n");
  return { workspace, sink, result, text, all };
}

setFlagsFromString("--expose_gc");
const gc = runInNewContext("gc") as () => void;

describe("positive", () => {
  it("writes each page as Markdown with front matter, linking to pages and files relatively", async () => {
    const { text } = await write();
    const q1 = text("Plans/Q1.md");
    expect(q1.startsWith("---\nid: pg_q1\ntitle: Q1\norder: 1\n")).toBe(true);
    expect(q1).toContain("about [Plans](index.md) by");
    expect(q1).toContain("\n[Tasks](../Tasks/Tasks.csv)\n");
    expect(q1).toMatch(/!\[A diagram\]\(\.\.\/_files\/[0-9a-f]{2}\/[0-9a-f]{64}\/diagram\.png\)/);
    expect(q1).toContain("report%20%28final%29.pdf)");
    expect(text("Plans/index.md")).toContain("icon: 📋");
    expect(text("Mine.md")).toContain("private: true");
  });

  it("writes each database as a CSV of what people would type, computed values included, and a schema", async () => {
    const { text } = await write();
    expect(text("Tasks/Tasks.csv").startsWith("\uFEFF")).toBe(true);
    const [header, rw1, rw2, rw3] = text("Tasks/Tasks.csv").slice(1).split("\r\n");
    expect(header).toBe("id,Name,Notes,Done,Status,Tags,Due,Urgent,Owner,Link,Project,Score,Checked,Uses old");
    // A text cell that would run as a formula is guarded; a negative number isn't.
    expect(rw1).toBe("rw_1,Fix the login,'=SUM(A1),-5,To do,\"a, b, c\",2026-12-24,true,Ada Lovelace,https://example.com/x,Launch,-10,2026,#N/A");
    expect(rw2!.startsWith('rw_2,Write docs,"line one\nline ""two"", with a comma",0.25,')).toBe(true);
    expect(rw2).toContain('"Launch, Beta",10,2026');
    expect(rw3).toBe("rw_3,,,,,,,,,,,0,2026,#N/A");
    expect(text("Projects/Projects.csv")).toContain("pr_1,Launch,\"Fix the login, Write docs\",2");
    const schema = parse(text("Tasks/Tasks.schema.yaml")) as { properties: Array<Record<string, unknown>>; views: unknown[] };
    const score = schema.properties.find((p) => p["name"] === "Score")!;
    expect(score["formula"]).toBe("IF([Urgent]; [Done] * 2; LEN([Name]))");
    expect(score["computed"]).toBe(true);
    expect(schema.properties.some((p) => p["name"] === "Old")).toBe(false);
    expect(schema.views).toHaveLength(2);
  });

  it("says in workspace.yaml what it is, when, by whom, and what it left out", async () => {
    const { text } = await write();
    const manifest = parse(text(MANIFEST)) as Record<string, unknown>;
    expect(manifest).toMatchObject({ format: "flat-workspace-export", version: 1, workspace: { id: "w_golden", name: "Golden" }, clock: { zone: "UTC" }, counts: { pages: 80, databases: 2, rows: 5, files: 3, comments: 4 } });
    expect(text(MANIFEST)).not.toMatch(/[&*]a\d/);
  });

  it("names what Markdown couldn't hold, which _exact keeps", async () => {
    const { result, text } = await write();
    expect(result.lost.get("pg_q1")).toEqual(["image-width"]);
    expect(text("_exact/pages-0001.jsonl")).toContain('"width":320');
  });
});

describe("negative", () => {
  it("never writes the title of a page outside the export, or a path to a file outside it", async () => {
    const { text, all } = await write();
    const q1 = text("Plans/Q1.md");
    expect(q1).toContain("\na page\n");
    expect(q1).toContain("\nSomeone else's\n");
    expect(q1).not.toContain(aid("hidden"));
    // _exact holds neither: the links became text there too.
    expect(text("_exact/pages-0001.jsonl")).not.toContain("pg_someone_elses");
    expect(all).not.toContain(aid("hidden"));
  });

  it("writes no row whose database isn't in the export, and no edge or value of a row outside it", async () => {
    const golden = await goldenWorkspace();
    // A row of Projects that the exporter can't open: the source leaves its page out, but its edge comes along.
    const hidden: Workspace = {
      ...golden,
      pages: [...golden.pages, { ...golden.pages.find((p) => p.id === "pr_2")!, id: "pr_hidden", title: "Secret project", parentId: "db_nowhere" }],
      databases: golden.databases.map((d) => (d.id === "db_tasks" ? { ...d, edges: [...d.edges, { id: "e_hidden", propertyId: pid("rel"), fromRow: "rw_1", toRow: "pr_secret" }] } : d)),
    };
    const { all, text } = await write(hidden);
    expect(all).not.toContain("Secret project");
    expect(all).not.toContain("pr_secret");
    expect(all).not.toContain("e_hidden");
    expect(text("Projects/Projects.csv")).toContain("pr_1,Launch,\"Fix the login, Write docs\",2");
  });

  it("writes a body that isn't a valid document to _exact as it was, with no Markdown, and says so", async () => {
    const golden = await goldenWorkspace();
    const bodies = new Map(golden.bodies);
    bodies.set("pg_index", { type: "doc", content: [{ type: "nonsense" }] });
    const { result, text } = await write({ ...golden, bodies });
    expect(result.invalid).toEqual(["pg_index"]);
    expect(text("Plans/index (page).md").endsWith("---\n\n")).toBe(true);
    expect(text("_exact/pages-0001.jsonl")).toContain('"type":"nonsense"');
  });

  it("refuses a snapshot time that isn't a time", async () => {
    const golden = await goldenWorkspace();
    await expect(writeWorkspace(memorySource({ ...golden, exportedAt: "yesterday" }), memorySink(golden.bytes))).rejects.toThrow(RangeError);
  });
  it("writes nothing of a row the exporter can't see, however its database lists it: no id, cell or count", async () => {
    const golden = await goldenWorkspace();
    const hidden: Workspace = {
      ...golden,
      databases: golden.databases.map((d) =>
        d.id === "db_projects"
          ? { ...d, rows: [...d.rows, { id: "pr_hidden", cells: { [pid("ptext")]: "Merger plans" }, unconverted: {} }] }
          : d.id === "db_tasks"
            ? { ...d, edges: [...d.edges, { id: "e_tohidden", propertyId: pid("rel"), fromRow: "rw_3", toRow: "pr_hidden" }] }
            : d,
      ),
    };
    const { all, text } = await write(hidden);
    for (const secret of ["pr_hidden", "Merger plans", "e_tohidden"]) expect(all).not.toContain(secret);
    // rw_3 links to nothing it can show: its Project is empty, and Launch still counts two tasks.
    expect(text("Tasks/Tasks.csv")).toContain("\r\nrw_3,,,,,,,,,,,0,");
    expect(text("Projects/Projects.csv")).toContain('pr_1,Launch,"Fix the login, Write docs",2');
  });

  it("names no database the export doesn't hold: a relation to one, and rollups through it, are left out", async () => {
    const golden = await goldenWorkspace();
    const out: Workspace = { ...golden, databases: golden.databases.map((d) => (d.id === "db_tasks" ? { ...d, properties: [...d.properties, { position: "z0", property: { id: pid("hiddenrel"), name: "Secret link", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "db_hidden" } }, { position: "z1", property: { id: pid("hiddenroll"), name: "Secret count", version: 0, deletedAt: null, type: "rollup", relationPropertyId: pid("hiddenrel"), targetPropertyId: pid("x"), aggregate: "count" } }] } : d)) };
    const { all } = await write(out);
    for (const secret of ["db_hidden", "Secret link", "Secret count", pid("hiddenrel")]) expect(all).not.toContain(secret);
  });
  it("writes no view part, and no rollup, that names something the export doesn't hold", async () => {
    const golden = await goldenWorkspace();
    const out: Workspace = {
      ...golden,
      databases: golden.databases.map((d) =>
        d.id === "db_tasks"
          ? {
              ...d,
              properties: [...d.properties, { position: "z0", property: { id: pid("hiddenrel"), name: "Secret link", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "db_hidden" } }],
              views: d.views.map((v, i) => (i === 0 ? { ...v, view: { ...v.view, filters: [...v.view.filters, { propertyId: pid("rel"), operator: "contains", value: ["pr_1", "pr_hidden"] }, { propertyId: pid("hiddenrel"), operator: "isEmpty" }], sorts: [...v.view.sorts, { propertyId: pid("hiddenrel"), direction: "asc" }], hiddenPropertyIds: [...v.view.hiddenPropertyIds, pid("hiddenrel")], columnWidths: { ...v.view.columnWidths, [pid("hiddenrel")]: 200 }, columnTotals: { ...v.view.columnTotals, [pid("hiddenrel")]: "filled" } } } : v)),
            }
          : // A rollup in Projects, through the backlink, onto the Tasks relation to the hidden database.
            { ...d, properties: [...d.properties, { position: "z0", property: { id: pid("rollhidden"), name: "Secret roll", version: 0, deletedAt: null, type: "rollup", relationPropertyId: pid("back"), targetPropertyId: pid("hiddenrel"), aggregate: "count" } }] },
      ),
    };
    const { all, text } = await write(out);
    for (const secret of ["pr_hidden", pid("hiddenrel"), "Secret roll", pid("rollhidden")]) expect(all).not.toContain(secret);
    // What the view may name is kept.
    expect(text("Tasks/Tasks.schema.yaml")).toContain("- pr_1");
    expect((parse(text("Tasks/Tasks.schema.yaml")) as { views: Array<{ columnWidths?: unknown }> }).views.map((v) => v.columnWidths)).toEqual([{ title: 340, [pid("text")]: 420, [pid("rel")]: 90 }, undefined]);
    expect((parse(text("Tasks/Tasks.schema.yaml")) as { views: Array<{ columnTotals?: unknown }> }).views.map((v) => v.columnTotals)).toEqual([{ title: "rows", [pid("number")]: "sum", [pid("rel")]: "filled" }, undefined]);
  });

});

describe("edge cases", () => {
  it("holds few databases' rows at once, however many there are", async () => {
    const w = await goldenWorkspace();
    const database = w.pages.find((p) => p.kind === "database")!;
    const more = Array.from({ length: 12 }, (_, i) => ({ ...database, id: `db_more_${i}`, title: `More ${i}`, parentId: null }));
    const source = memorySource({ ...w, pages: [...w.pages, ...more] });
    // Whether each copy handed over is still held is asked of the garbage collector.
    const made: WeakRef<object>[] = [];
    let held = 0;
    const counted = {
      ...source,
      database: async (id: string) => {
        if (!id.startsWith("db_more_")) return source.database(id);
        // Asked once, as the last is read: collecting is slow on a busy runner. Were they all kept, 11 would be.
        if (made.length === 11) {
          gc();
          held = made.filter((r) => r.deref() !== undefined).length;
        }
        const rows: object[] = [];
        made.push(new WeakRef(rows));
        return { id, properties: [], formulas: [], views: [], rows, edges: [] } as never;
      },
    };
    await writeWorkspace(counted, memorySink(w.bytes));
    expect(made).toHaveLength(12);
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThanOrEqual(4);
    // A minute, as for the check below: a busy runner has taken over 5 s, and how long it takes isn't what's tested.
  }, 60_000);

  it("gives siblings of one name their numbers in linear time, and links to a row whose only block was hidden by its CSV", async () => {
    const golden = await goldenWorkspace();
    const bodies = new Map(golden.bodies);
    bodies.set("rw_2", { type: "doc", content: [{ type: "image", attrs: { id: "b_only", attachmentId: aid("hidden"), url: null, alt: "", width: null } }] });
    bodies.set("pg_mine", { type: "doc", content: [{ type: "pageLink", attrs: { id: "b_torow", pageId: "rw_2" } }] });
    const { text, sink } = await write({ ...golden, bodies });
    expect(sink.files.has("Tasks/Write docs.md")).toBe(false);
    expect(text("Mine.md")).toContain("[Write docs](Tasks/Tasks.csv)");
    const T = "2026-12-01T00:00:00.000Z";
    const untitled = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `u${i}`, parentId: null, kind: "page" as const, title: "", icon: null, sortKey: `a${String(i).padStart(5, "0")}`, private: false, createdAt: T, updatedAt: T }));
    expect(growth((n) => placePages(untitled(n)), 4_000)).toBeLessThan(8);
    expect(placePages(untitled(16_000)).get("u15999")!.file).toBe("Untitled (16000).md");
  }, 60_000);

  it("makes the same bytes whatever order the source gives things in", async () => {
    const golden = await goldenWorkspace();
    const one = await write(golden);
    const reversed: Workspace = {
      ...golden,
      pages: [...golden.pages].reverse(),
      attachments: [...golden.attachments].reverse(),
      people: [...golden.people].reverse(),
      databases: golden.databases.map((d) => ({ ...d, properties: [...d.properties].reverse(), formulas: [...d.formulas].reverse(), views: [...d.views].reverse(), rows: [...d.rows].reverse().map((r) => ({ ...r, cells: Object.fromEntries(Object.entries(r.cells).reverse()) })), edges: [...d.edges].reverse() })),
      threads: new Map([...golden.threads].map(([k, v]) => [k, [...v].reverse()])),
    };
    const two = await write(reversed);
    expect([...two.sink.files.keys()].sort()).toEqual([...one.sink.files.keys()].sort());
    for (const [path, bytes] of one.sink.files) expect(dec.decode(two.sink.files.get(path)!), path).toBe(dec.decode(bytes));
  });

  it("links to a row with no file of its own by its database's CSV, and lists only the people it names", async () => {
    const golden = await goldenWorkspace();
    const bodies = new Map(golden.bodies);
    bodies.set("pg_mine", { type: "doc", content: [{ type: "pageLink", attrs: { id: "b_torow", pageId: "rw_2" } }] });
    const { text, sink } = await write({ ...golden, bodies, people: [...golden.people, { id: "u_stranger", name: "Not in anything" }] });
    expect(sink.files.has("Tasks/Write docs.md")).toBe(false);
    expect(text("Mine.md")).toContain("[Write docs](Tasks/Tasks.csv)");
    expect(text(MANIFEST)).not.toContain("u_stranger");
    expect((parse(text(MANIFEST)) as { people: { id: string }[] }).people.map((p) => p.id)).toEqual(["u_ada", "u_lin"]);
  });

  it("writes a file once per path, however many attachments share it", async () => {
    const golden = await goldenWorkspace();
    const twin = { ...golden.attachments[0]!, id: aid("twin"), pageId: "pg_index" };
    const { sink } = await write({ ...golden, attachments: [...golden.attachments, twin], bytes: new Map([...golden.bytes, [aid("twin"), golden.bytes.get(aid("image"))!]]) });
    expect([...sink.files.keys()].filter((p) => p.endsWith("/diagram.png"))).toHaveLength(1);
  });

  it("leaves out a row with no text, and a database's body, from the Markdown; _exact has both", async () => {
    const { sink, text } = await write();
    expect(sink.files.has("Tasks/Write docs.md")).toBe(false);
    expect(sink.files.has("Tasks/Fix the login.md")).toBe(true);
    expect(text("_exact/pages-0001.jsonl")).toContain('"id":"rw_2"');
  });

  it("splits _exact at the size it's given, never inside a line", async () => {
    const { sink } = await write(undefined, 1_000);
    const shards = [...sink.files.keys()].filter((p) => p.startsWith("_exact/pages-")).sort();
    expect(shards[0]).toBe("_exact/pages-0001.jsonl");
    expect(shards.length).toBeGreaterThan(5);
    for (const path of shards) for (const line of dec.decode(sink.files.get(path)!).split("\n").filter((l) => l !== "")) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("writes an empty workspace as its manifest alone", async () => {
    const golden = await goldenWorkspace();
    const { sink } = await write({ ...golden, pages: [], databases: [], attachments: [], bodies: new Map(), threads: new Map(), bytes: new Map() });
    expect([...sink.files.keys()]).toEqual([MANIFEST]);
  });
});

describe("edge cases: values", () => {
  const T = "2026-12-01T00:00:00.000Z";
  const row = (id: string, parentId: string, title = id): ExportPage => ({ id, parentId, kind: "row", title, icon: null, sortKey: "a0", private: false, createdAt: T, updatedAt: T });

  it("writes stored cells as a person would type them, and nothing for what isn't a value", () => {
    const names = new Map([["u_1", "Ada"]]);
    const select = { id: pid("s"), name: "S", version: 0, deletedAt: null, type: "select" as const, options: [{ id: "o1", name: "One" }] };
    expect(storedText("o1", select, names)).toBe("One");
    expect(storedText("gone", select, names)).toBe("");
    expect(storedText(["u_1", "u_gone"], { id: pid("p"), name: "P", version: 0, deletedAt: null, type: "person" }, names)).toBe("Ada");
    expect(storedText(Number.NaN, { id: pid("n"), name: "N", version: 0, deletedAt: null, type: "number", format: "plain" }, names)).toBe("");
    expect(storedText("x", { id: pid("c"), name: "C", version: 0, deletedAt: null, type: "checkbox" }, names)).toBe("");
    expect(storedText(5, { id: pid("t"), name: "T", version: 0, deletedAt: null, type: "text" }, names)).toBe("");
    expect(storedText(null, select, names)).toBe("");
  });

  it("counts only rows in the export in a rollup, as a device would", () => {
    const tasks: ExportDatabase = { id: "d1", properties: [{ position: "a0", property: { id: pid("r"), name: "R", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "d2" } }, { position: "a1", property: { id: pid("c"), name: "C", version: 0, deletedAt: null, type: "rollup", relationPropertyId: pid("r"), targetPropertyId: titlePropertyId("d2"), aggregate: "count" } }], formulas: [], views: [], rows: [{ id: "t1", cells: {}, unconverted: {} }], edges: [{ id: "e1", propertyId: pid("r"), fromRow: "t1", toRow: "x1" }, { id: "e2", propertyId: pid("r"), fromRow: "t1", toRow: "x2" }] };
    const other: ExportDatabase = { id: "d2", properties: [], formulas: [], views: [], rows: [{ id: "x1", cells: {}, unconverted: {} }, { id: "x2", cells: {}, unconverted: {} }], edges: [] };
    const db = (id: string): ExportPage => ({ id, parentId: null, kind: "database", title: id, icon: null, sortKey: "a0", private: false, createdAt: T, updatedAt: T });
    const visible = new Map([db("d1"), db("d2"), row("t1", "d1"), row("x1", "d2", "Seen")].map((p) => [p.id, p]));
    const texts = cellTexts(keepExported(tasks, visible), [keepExported(other, visible)], visible, [], Date.parse(T));
    expect(texts.text("t1", tasks.properties[0]!.property)).toBe("Seen");
    expect(texts.text("t1", tasks.properties[1]!.property)).toBe("1");
    expect(texts.text("missing", tasks.properties[1]!.property)).toBe("");
  });
});
