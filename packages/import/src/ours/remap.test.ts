import { writeWorkspace } from "@workspace/export/workspace";
import { aid, archiveOf, goldenWorkspace, memorySink, memorySource, pid } from "@workspace/export/workspace/testing";
import { titlePropertyId } from "@workspace/schema/title";
import { describe, expect, it } from "vitest";
import { readWorkspaceExport, type ReadWorkspace } from "./read.ts";
import { remapWorkspace, type IdKind } from "./remap.ts";

/**
 * Every id made new, every reference following it (docs/design/workspace-export.md, "Importing it back"): an archive
 * can't name anything already in the destination, and nothing points where it didn't.
 */

async function golden(): Promise<ReadWorkspace> {
  const w = await goldenWorkspace();
  const sink = memorySink(w.bytes);
  await writeWorkspace(memorySource(w), sink);
  return readWorkspaceExport(archiveOf(sink.files));
}

const PREFIX: Record<IdKind, string> = { page: "n_", property: "p_new", view: "nv_", edge: "ne_", thread: "nt_", comment: "nc_", attachment: "a_new" };
const newId = (kind: IdKind, id: string) => (kind === "property" ? `${PREFIX[kind]}${id.slice(2)}`.slice(0, 63) : `${PREFIX[kind]}${id}`);
const members = new Map([["u_ada", "u_ada_here"]]);
const person = (id: string) => members.get(id) ?? null;

/** Every string anywhere in a value. */
function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value instanceof Map) for (const [k, v] of value) strings([k, v], out);
  else if (typeof value === "object" && value !== null) for (const [k, v] of Object.entries(value)) strings([k, v], out);
  return out;
}

describe("positive", () => {
  it("gives every page, property, view, edge, thread, comment and file a new id", async () => {
    const read = await golden();
    const out = remapWorkspace(read, { newId, person });
    expect(out.pages.every((p) => p.id.startsWith("n_"))).toBe(true);
    expect(out.pages.every((p) => p.parentId === null || p.parentId.startsWith("n_"))).toBe(true);
    for (const d of out.databases) {
      expect(d.id.startsWith("n_")).toBe(true);
      expect(d.properties.every((p) => p.property.id.startsWith("p_new"))).toBe(true);
      expect(d.views.every((v) => v.view.id.startsWith("nv_") && v.view.databaseId === d.id)).toBe(true);
      expect(d.edges.every((e) => e.id.startsWith("ne_") && e.fromRow.startsWith("n_") && e.toRow.startsWith("n_"))).toBe(true);
      expect(d.rows.every((r) => r.id.startsWith("n_") && Object.keys(r.cells).every((k) => k.startsWith("p_new")))).toBe(true);
    }
    expect(out.files.every((f) => f.attachment.id.startsWith("a_new") && f.attachment.pageId.startsWith("n_"))).toBe(true);
    const threads = [...out.threads.values()].flat();
    expect(threads.every((t) => t.id.startsWith("nt_") && t.comments.every((c) => c.id.startsWith("nc_")))).toBe(true);
    // No old page, property or file id survives anywhere but where it's scoped (block ids, option ids).
    const old = new Set([...read.pages.map((p) => p.id), ...read.databases.flatMap((d) => d.properties.map((p) => p.property.id)), ...read.files.map((f) => f.attachment.id)]);
    const left = strings([out.pages, out.bodies, out.databases, out.threads, out.files]).filter((s) => old.has(s));
    expect(left).toEqual([]);
  });

  it("derives a database's title property from its new id, wherever it's named", async () => {
    const read = await golden();
    const out = remapWorkspace(read, { newId, person });
    const tasks = out.databases.find((d) => d.id === "n_db_tasks")!;
    const projects = out.databases.find((d) => d.id === "n_db_projects")!;
    const score = tasks.formulas.find((f) => f.propertyId === newId("property", pid("formula")))!;
    expect(score.source).toContain(`[#${titlePropertyId("n_db_tasks")}]`);
    expect(score.source).not.toContain(titlePropertyId("db_tasks"));
    const count = projects.properties.find((p) => p.property.type === "rollup")!.property as { targetPropertyId: string; relationPropertyId: string };
    expect(count.targetPropertyId).toBe(titlePropertyId("n_db_tasks"));
    expect(count.relationPropertyId).toBe(newId("property", pid("back")));
  });

  it("points relations, backlinks, views and filters at the new ids", async () => {
    const read = await golden();
    const out = remapWorkspace(read, { newId, person });
    const tasks = out.databases.find((d) => d.id === "n_db_tasks")!;
    const rel = tasks.properties.find((p) => p.property.type === "relation")!.property as { targetDatabaseId: string; backlinkPropertyId?: string };
    expect(rel).toMatchObject({ targetDatabaseId: "n_db_projects", backlinkPropertyId: newId("property", pid("back")) });
    const table = tasks.views.find((v) => v.view.type === "table")!.view;
    expect(table.filters[0]).toEqual({ propertyId: newId("property", pid("person")), operator: "equals", value: "u_ada_here" });
    expect(table.sorts[0]!.propertyId).toBe("title");
    expect(table.hiddenPropertyIds).toEqual([newId("property", pid("url"))]);
    expect(table.columnWidths).toEqual({ title: 340, [newId("property", pid("text"))]: 420, [newId("property", pid("rel"))]: 90 });
    expect(table.columnTotals).toEqual({ title: "rows", [newId("property", pid("number"))]: "sum", [newId("property", pid("rel"))]: "filled" });
    expect(tasks.views.find((v) => v.view.type === "board")!.view.groupByPropertyId).toBe(newId("property", pid("select")));
    // Option ids are the property's own: they stay.
    expect(tasks.rows.find((r) => r.id === "n_rw_1")!.cells[newId("property", pid("select"))]).toBe("o_todo");
  });

  it("keeps a person the destination has, and writes anyone else as their name", async () => {
    const read = await golden();
    const out = remapWorkspace(read, { newId, person });
    const body = JSON.stringify(out.bodies.get("n_pg_q1"));
    expect(body).toContain('"targetId":"u_ada_here"');
    const tasks = out.databases.find((d) => d.id === "n_db_tasks")!;
    expect(tasks.rows.find((r) => r.id === "n_rw_1")!.cells[newId("property", pid("person"))]).toBe("u_ada_here");
    // Lin isn't in the destination: the mention in a comment's text becomes "@Lin".
    const nobody = remapWorkspace(read, { newId, person: () => null });
    expect(JSON.stringify(nobody.bodies.get("n_pg_q1"))).toContain('"text":"@Ada Lovelace"');
    expect(nobody.databases.find((d) => d.id === "n_db_tasks")!.rows.find((r) => r.id === "n_rw_1")!.cells[newId("property", pid("person"))]).toBeNull();
    // Comments are never by anyone: the importer writes them.
    expect([...out.threads.values()].flat().flatMap((t) => t.comments).every((c) => c.authorId === null && c.authorName !== "")).toBe(true);
  });
});

describe("negative", () => {
  it("writes links and files outside the export as text, and notes them, as a crafted _exact could hold them", async () => {
    const read = await golden();
    // The writer never writes these; an archive someone made could.
    const bodies = new Map(read.bodies);
    bodies.set("pg_mine", { type: "doc", content: [{ type: "pageLink", attrs: { id: "b_plout", pageId: "pg_someone_elses" } }, { type: "image", attrs: { id: "b_hidden", attachmentId: aid("hidden"), url: null, alt: "Someone else's", width: null } }] });
    const out = remapWorkspace({ ...read, bodies }, { newId, person });
    const body = JSON.stringify(out.bodies.get("n_pg_mine"));
    expect(body).not.toContain("pg_someone_elses");
    expect(body).not.toContain(aid("hidden"));
    expect(body).toContain('"attrs":{"id":"b_plout"},"content":[{"type":"text","text":"a page"}]');
    expect(body).toContain('"attrs":{"id":"b_hidden"},"content":[{"type":"text","text":"Someone else\'s"}]');
    expect(out.notes.map((n) => n.code)).toEqual(expect.arrayContaining(["link-outside", "file-outside"]));
  });

  it("empties a formula that can't move to the new ids, and notes it", async () => {
    const read = await golden();
    const broken: ReadWorkspace = { ...read, databases: read.databases.map((d) => ({ ...d, formulas: d.formulas.map((f) => ({ ...f, source: "1 +" })) })) };
    const out = remapWorkspace(broken, { newId, person });
    expect(out.databases.flatMap((d) => d.formulas).every((f) => f.source === "" && f.languageVersion === 1)).toBe(true);
    expect(out.notes.filter((n) => n.code === "formula-unmapped").length).toBe(3);
  });
});

describe("edge cases", () => {

  it("writes a page mention of a page outside the export as text", async () => {
    const read = await golden();
    const bodies = new Map(read.bodies);
    bodies.set("pg_mine", { type: "doc", content: [{ type: "paragraph", attrs: { id: "b_m" }, content: [{ type: "mention", attrs: { kind: "page", targetId: "pg_gone" } }, { type: "mention", attrs: { kind: "user", targetId: "u_nobody" } }] }] });
    const out = remapWorkspace({ ...read, bodies }, { newId, person });
    expect(out.bodies.get("n_pg_mine")).toEqual({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_m" }, content: [{ type: "text", text: "a page" }, { type: "text", text: "@someone" }] }] });
  });

  it("moves a relation filter's rows to their new ids, dropping rows that aren't here", async () => {
    const read = await golden();
    const tasks = read.databases.find((d) => d.id === "db_tasks")!;
    const view = tasks.views[0]!.view;
    const filtered: ReadWorkspace = {
      ...read,
      databases: read.databases.map((d) => (d === tasks ? { ...d, views: [{ ...d.views[0]!, view: { ...view, filters: [{ propertyId: pid("rel"), operator: "contains", value: ["pr_1", "pr_gone", 3] }, { propertyId: pid("rel"), operator: "contains", value: "pr_2" }, { propertyId: "title", operator: "isEmpty" }] } as unknown as typeof view }, ...d.views.slice(1)] } : d)),
    };
    const out = remapWorkspace(filtered, { newId, person });
    const filters = out.databases.find((d) => d.id === "n_db_tasks")!.views[0]!.view.filters;
    expect(filters).toEqual([{ propertyId: newId("property", pid("rel")), operator: "contains", value: ["n_pr_1"] }, { propertyId: newId("property", pid("rel")), operator: "contains", value: ["n_pr_2"] }, { propertyId: "title", operator: "isEmpty" }]);
  });
  it("leaves a page with no body, a database with no rows and a workspace with nothing alone", async () => {
    const read = await golden();
    const empty: ReadWorkspace = { ...read, pages: [], bodies: new Map(), databases: [], threads: new Map(), files: [] };
    const out = remapWorkspace(empty, { newId, person });
    expect(out.pages).toEqual([]);
    expect(out.notes).toEqual(read.notes);
    const once = remapWorkspace(read, { newId, person });
    expect(once.bodies.get("n_pg_con")).toBeNull();
  });

  it("keeps a multi-person cell's people the destination has, in order", async () => {
    const read = await golden();
    const tasks = read.databases.find((d) => d.id === "db_tasks")!;
    const many: ReadWorkspace = { ...read, databases: read.databases.map((d) => (d === tasks ? { ...d, rows: d.rows.map((r) => (r.id === "rw_1" ? { ...r, cells: { ...r.cells, [pid("person")]: ["u_lin", "u_ada", 7] } } : r)) } : d)) };
    const out = remapWorkspace(many, { newId, person });
    expect(out.databases.find((d) => d.id === "n_db_tasks")!.rows.find((r) => r.id === "n_rw_1")!.cells[newId("property", pid("person"))]).toEqual(["u_ada_here"]);
  });
});
