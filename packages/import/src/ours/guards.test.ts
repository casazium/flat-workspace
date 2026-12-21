import { writeWorkspace, type ExportDatabase } from "@workspace/export/workspace";
import { aid, archiveOf, goldenWorkspace, growth, memorySink, memorySource, pid } from "@workspace/export/workspace/testing";
import { titlePropertyId } from "@workspace/schema/title";
import { describe, expect, it } from "vitest";
import { keepIds } from "./edited.ts";
import { attachmentName, OURS_LIMITS, readWorkspaceExport, type ExportArchive } from "./read.ts";
import { remapWorkspace, type IdKind } from "./remap.ts";

/**
 * What a crafted archive could try against the reader and the id map (docs/design/workspace-export.md, "Trusting
 * nothing in the archive"): loops, ids that collide with derived ones, references that would carry an archive's ids
 * into the destination, and records that make it do more work than the archive's size.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

async function files(): Promise<Map<string, Uint8Array>> {
  const w = await goldenWorkspace();
  const sink = memorySink(w.bytes);
  await writeWorkspace(memorySource(w), sink);
  return sink.files;
}

function editRecords(source: ReadonlyMap<string, Uint8Array>, kind: string, change: (record: Record<string, unknown>) => Record<string, unknown> | Record<string, unknown>[] | null): Map<string, Uint8Array> {
  const path = `_exact/${kind}-0001.jsonl`;
  const lines = dec
    .decode(source.get(path)!)
    .split("\n")
    .filter((l) => l !== "")
    .flatMap((l) => {
      const out = change(JSON.parse(l) as Record<string, unknown>);
      return out === null ? [] : Array.isArray(out) ? out : [out];
    });
  const copy = new Map(source);
  copy.set(path, enc.encode(lines.map((r) => `${JSON.stringify(r)}\n`).join("")));
  return copy;
}

const db = (id: string, change: (d: ExportDatabase) => Record<string, unknown>) => (r: Record<string, unknown>) => (r["id"] === id ? change(r as unknown as ExportDatabase) : r);
const codes = (read: { notes: readonly { code: string }[] }) => read.notes.map((n) => n.code);
const newId = (kind: IdKind, id: string) => (kind === "property" ? `p_new${id.slice(2)}`.slice(0, 63) : `n_${id}`);
/** Counts every read, to show an archive can't make the reader read one file over and over. */
function counting(archive: ExportArchive) {
  const reads = new Map<string, number>();
  return { reads, archive: { ...archive, read: (path: string) => (reads.set(path, (reads.get(path) ?? 0) + 1), archive.read(path)) } };
}

describe("positive", () => {
  it("breaks a loop of parents at a page that isn't a row, which comes back at the top", async () => {
    const archive = editRecords(await files(), "pages", (r) => {
      const page = r["page"] as Record<string, unknown>;
      if (page["id"] === "pg_plans") return { ...r, page: { ...page, parentId: "pg_q1" } };
      if (page["id"] === "pg_con") return { ...r, page: { ...page, parentId: "pg_con" } };
      return r;
    });
    const read = await readWorkspaceExport(archiveOf(archive));
    const byId = new Map(read.pages.map((p) => [p.id, p]));
    expect(byId.get("pg_con")!.parentId).toBeNull();
    // pg_plans → pg_q1 → pg_plans: one of them is cut loose, and every page reaches the top.
    for (const p of read.pages) {
      const seen = new Set<string>();
      for (let at: string | null = p.id; at !== null; at = byId.get(at)?.parentId ?? null) {
        expect(seen.has(at)).toBe(false);
        seen.add(at);
      }
    }
    expect(codes(read).filter((c) => c === "parent-loop")).toHaveLength(2);
  });

  it("maps a view's references, a rollup's target and a kept value's people to the new ids, and nothing else", async () => {
    const archive = editRecords(
      await files(),
      "databases",
      db("db_tasks", (d) => ({ ...d, rows: d.rows.map((r) => (r.id === "rw_1" ? { ...r, unconverted: { [pid("person")]: { property: { id: pid("person"), name: "Was", version: 0, deletedAt: null, type: "person" }, value: "u_ada" } } } : r)) })),
    );
    const read = await readWorkspaceExport(archiveOf(archive));
    const out = remapWorkspace(read, { newId, person: (id) => (id === "u_ada" ? "u_here" : null) });
    const tasks = out.databases.find((d) => d.id === "n_db_tasks")!;
    expect(tasks.rows.find((r) => r.id === "n_rw_1")!.unconverted[newId("property", pid("person"))]).toEqual({ property: { id: newId("property", pid("person")), name: "Was", version: 0, deletedAt: null, type: "person" }, value: "u_here" });
  });
});

describe("negative", () => {
  it("refuses a property that takes a database's title id, so derived ids can't be pointed elsewhere", async () => {
    const archive = editRecords(await files(), "databases", db("db_projects", (d) => ({ ...d, properties: [...d.properties, { position: "z0", property: { id: titlePropertyId("db_tasks"), name: "Stolen", version: 0, deletedAt: null, type: "text" } }] })));
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.databases.flatMap((d) => d.properties.map((p) => p.property.id))).not.toContain(titlePropertyId("db_tasks"));
    expect(codes(read)).toContain("property-invalid");
  });

  it("leaves out a rollup whose property isn't in the database its relation reaches", async () => {
    const archive = editRecords(
      await files(),
      "databases",
      db("db_projects", (d) => ({ ...d, properties: d.properties.map((p) => (p.property.type === "rollup" ? { ...p, property: { ...p.property, targetPropertyId: pid("nowhere") } } : p)) })),
    );
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.databases.find((d) => d.id === "db_projects")!.properties.some((p) => p.property.type === "rollup")).toBe(false);
    expect(codes(read)).toContain("rollup-invalid");
  });

  it("drops a view's references to another database's properties or to none, keeping the view", async () => {
    const archive = editRecords(
      await files(),
      "databases",
      db("db_tasks", (d) => ({
        ...d,
        views: d.views.map((v, i) => (i === 0 ? { ...v, view: { ...v.view, filters: [...v.view.filters, { propertyId: pid("back"), operator: "contains", value: ["rw_1"] }], sorts: [...v.view.sorts, { propertyId: "p_ghost00000000000000000", direction: "asc" }], hiddenPropertyIds: [...v.view.hiddenPropertyIds, "p_ghost00000000000000000"] } } : { ...v, view: { ...v.view, groupByPropertyId: "p_ghost00000000000000000" } })),
      })),
    );
    const read = await readWorkspaceExport(archiveOf(archive));
    const [table, board] = read.databases.find((d) => d.id === "db_tasks")!.views.map((v) => v.view);
    expect(table!.filters.map((f) => f.propertyId)).toEqual([pid("person")]);
    expect(table!.sorts.map((s) => s.propertyId)).toEqual(["title"]);
    expect(table!.hiddenPropertyIds).toEqual([pid("url")]);
    expect(board!.groupByPropertyId).toBeUndefined();
    expect(codes(read).filter((c) => c === "view-reference-invalid")).toHaveLength(2);
    const out = JSON.stringify(remapWorkspace(read, { newId, person: () => null }).databases);
    expect(out).not.toContain("p_ghost");
  });

  it("keeps only cells a person could write, a deleted property's checked as if it were live", async () => {
    const archive = editRecords(
      await files(),
      "databases",
      db("db_tasks", (d) => ({ ...d, properties: d.properties.map((p) => (p.property.id === pid("url") ? { ...p, property: { ...p.property, deletedAt: "2026-12-01T00:00:00.000Z" } } : p)), rows: d.rows.map((r) => (r.id === "rw_1" ? { ...r, cells: { ...r.cells, [pid("url")]: "javascript:alert(1)", [pid("formula")]: { html: "<img onerror=x>" }, [pid("rel")]: ["pr_1"] } } : r)) })),
    );
    const read = await readWorkspaceExport(archiveOf(archive));
    const cells = read.databases.find((d) => d.id === "db_tasks")!.rows.find((r) => r.id === "rw_1")!.cells;
    expect(cells[pid("url")]).toBeUndefined();
    expect(cells[pid("formula")]).toBeUndefined();
    expect(cells[pid("rel")]).toBeUndefined();
    expect(cells[pid("text")]).toBe("=SUM(A1)");
  });

  it("leaves out a kept value under a property that names other databases or isn't valid", async () => {
    const archive = editRecords(
      await files(),
      "databases",
      db("db_tasks", (d) => ({ ...d, rows: d.rows.map((r) => (r.id === "rw_1" ? { ...r, unconverted: { [pid("rel")]: { property: { id: pid("rel"), name: "R", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "dest_db_secret" }, value: ["dest_row"] }, [pid("text")]: { property: { id: pid("text"), name: "T", version: 0, deletedAt: null, type: "number", format: "plain" }, value: "not a number" } } } : r)) })),
    );
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.databases.find((d) => d.id === "db_tasks")!.rows.find((r) => r.id === "rw_1")!.unconverted).toEqual({});
    expect(JSON.stringify(read.databases)).not.toContain("dest_");
  });

  it("drops a backlink that isn't the target database's relation pointing back", async () => {
    const archive = editRecords(await files(), "databases", db("db_tasks", (d) => ({ ...d, properties: d.properties.map((p) => (p.property.type === "relation" ? { ...p, property: { ...p.property, backlinkPropertyId: pid("text") } } : p)) })));
    const read = await readWorkspaceExport(archiveOf(archive));
    const rel = read.databases.find((d) => d.id === "db_tasks")!.properties.find((p) => p.property.type === "relation")!.property;
    expect(rel).not.toHaveProperty("backlinkPropertyId");
    expect(codes(read)).toContain("backlink-invalid");
  });

  it("names and types a file as an upload would, whatever its record claims", async () => {
    const archive = editRecords(await files(), "files", (r) => {
      const a = r["attachment"] as Record<string, unknown>;
      return a["id"] === aid("file") ? { ...r, attachment: { ...a, name: "../../x\u202Egnp.html", mediaType: "text/html" } } : r;
    });
    const read = await readWorkspaceExport(archiveOf(archive));
    const file = read.files.find((f) => f.attachment.id === aid("file"))!.attachment;
    expect(file).toMatchObject({ name: "xgnp.html", mediaType: "application/octet-stream" });
    expect(read.files.find((f) => f.attachment.id === aid("image"))!.attachment.mediaType).toBe("image/png");
    expect([attachmentName(""), attachmentName(".."), attachmentName("a\\b\u0000c")]).toEqual(["file", "file", "bc"]);
  });
});

describe("edge cases", () => {
  it("doesn't read a file to hash it when it's larger than an export writes one", async () => {
    const archive = await files();
    archive.set("Tasks/Tasks.csv", new Uint8Array(5_000));
    const { reads, archive: watched } = counting(archiveOf(archive));
    const read = await readWorkspaceExport(watched, { ...OURS_LIMITS, textBytes: 4_000 });
    expect(reads.get("Tasks/Tasks.csv")).toBeUndefined();
    expect(codes(read)).toContain("table-edited");
  });

  it("reads a file many records name once, and takes no page's Markdown path that isn't its own", async () => {
    let archive = editRecords(await files(), "files", (r) => {
      const a = r["attachment"] as Record<string, unknown>;
      return a["id"] === aid("file") ? [r, ...Array.from({ length: 50 }, (_, i) => ({ ...r, attachment: { ...a, id: aid(`copy${String(i).padStart(2, "0")}`) } }))] : r;
    });
    archive = editRecords(archive, "pages", (r) => {
      const page = r["page"] as Record<string, unknown>;
      if (page["id"] === "pg_notes2") return { ...r, path: "Notes.md" };
      if (page["id"] === "pg_mine") return { ...r, path: "_exact/pages-0001.jsonl" };
      return r;
    });
    const { reads, archive: watched } = counting(archiveOf(archive));
    const read = await readWorkspaceExport(watched);
    expect(read.files.filter((f) => f.attachment.name === "report (final).pdf")).toHaveLength(51);
    const pdf = [...reads.keys()].find((p) => p.endsWith("report (final).pdf"))!;
    expect(reads.get(pdf)).toBe(1);
    expect(codes(read).filter((c) => c === "page-path-invalid")).toHaveLength(2);
  });

  it("stops at the limits: files, properties, views and rows per database, edges, edited Markdown, and notes", async () => {
    const archive = await files();
    const read = await readWorkspaceExport(archiveOf(archive), { ...OURS_LIMITS, files: 1, propertiesPerDatabase: 2, viewsPerDatabase: 1, rowsPerDatabase: 1, edges: 1, notes: 3 });
    expect(read.files).toHaveLength(1);
    const tasks = read.databases.find((d) => d.id === "db_tasks")!;
    expect(tasks.views).toHaveLength(1);
    expect(tasks.rows).toHaveLength(1);
    expect(read.databases.flatMap((d) => d.edges).length).toBeLessThanOrEqual(1);
    expect(read.notes).toHaveLength(4);
    expect(read.notes[3]).toMatchObject({ code: "notes-more" });
    const edited = new Map(archive);
    edited.set("Plans/Q1.md", enc.encode(`${dec.decode(archive.get("Plans/Q1.md")!)}\nMore.\n`));
    const tight = await readWorkspaceExport(archiveOf(edited), { ...OURS_LIMITS, editedBytes: 10 });
    expect(codes(tight)).toEqual(["page-edited-too-much"]);
    const small = await readWorkspaceExport(archiveOf(edited), { ...OURS_LIMITS, docBytes: 2_000 });
    expect(codes(small)).toContain("page-edited-too-large");
  });

  it("counts rows apart from pages, so a workspace of many rows and few pages is read", async () => {
    const archive = await files();
    const read = await readWorkspaceExport(archiveOf(archive), { ...OURS_LIMITS, pages: 82, rows: 5 });
    expect(read.pages.filter((p) => p.kind === "row")).toHaveLength(5);
    await expect(readWorkspaceExport(archiveOf(archive), { ...OURS_LIMITS, pages: 82, rows: 4 })).rejects.toThrow(/more than 4 rows/);
    await expect(readWorkspaceExport(archiveOf(archive), { ...OURS_LIMITS, pages: 81, rows: 5 })).rejects.toThrow(/more than 81 pages/);
  });

  it("refuses an archive that asks for more reading than an import takes", async () => {
    await expect(readWorkspaceExport(archiveOf(await files()), { ...OURS_LIMITS, totalBytes: 10_000 })).rejects.toThrow(/larger|more reading/);
  });

  // The work is measured in this process's CPU time, so a busy machine makes it slower but not wrong.
  it("keeps ids in linear time however many blocks differ", { timeout: 120_000 }, () => {
    const p = (id: string, text: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
    const differing = (n: number) => {
      const old = { type: "doc", content: Array.from({ length: n }, (_, i) => p(`o${i}`, `old ${i}`)) };
      keepIds(Array.from({ length: n }, (_, i) => p(`n${i}`, `new ${i}`)), old);
    };
    expect(growth(differing, 5_000)).toBeLessThan(8);
    // Repeated blocks still match in order, each once.
    const same = { type: "doc", content: [p("a", "x"), p("b", "x"), p("c", "y")] };
    expect(keepIds([p("1", "x"), p("2", "y"), p("3", "x")], same).map((b) => (b as unknown as { attrs: { id: string } }).attrs.id)).toEqual(["a", "c", "3"]);
  });
});
