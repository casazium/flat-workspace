import { writeWorkspace } from "@workspace/export/workspace";
import { archiveOf, goldenWorkspace, memorySink, memorySource } from "@workspace/export/workspace/testing";
import { describe, expect, it } from "vitest";
import { readWorkspaceExport, type ReadWorkspace } from "../ours/read.ts";
import { remapWorkspace, type IdKind } from "../ours/remap.ts";
import { compareExports } from "./ours.ts";
import { constructScores, formatScore } from "./scores.ts";

/** Our format's fidelity (docs/design/workspace-export.md, "Fidelity"): two exports compared construct by construct. */

async function golden(): Promise<ReadWorkspace> {
  const w = await goldenWorkspace();
  const sink = memorySink(w.bytes);
  await writeWorkspace(memorySource(w), sink);
  return readWorkspaceExport(archiveOf(sink.files));
}
const GOLDEN = await golden();

/** The golden workspace as an import makes it: every id new, every person kept. */
const PREFIX: Record<IdKind, string> = { page: "n_", property: "p_new", view: "nv_", edge: "ne_", thread: "nt_", comment: "nc_", attachment: "a_new" };
const moved = (w: ReadWorkspace): ReadWorkspace =>
  remapWorkspace(w, { newId: (kind, id) => (kind === "property" ? `${PREFIX[kind]}${id.slice(2)}`.slice(0, 63) : `${PREFIX[kind]}${id}`), person: (id) => id });

const failed = (items: ReturnType<typeof compareExports>) => Object.fromEntries(items.filter((i) => i.outcome === "failed").map((i) => [i.construct, i.count]));
const total = (items: ReturnType<typeof compareExports>, construct: string) => items.filter((i) => i.construct === construct).reduce((n, i) => n + i.count, 0);

describe("positive", () => {
  it("scores an export against itself, and against itself under new ids, as exact in every construct", () => {
    for (const other of [GOLDEN, moved(GOLDEN)]) {
      const items = compareExports(GOLDEN, other);
      expect(failed(items)).toEqual({});
      expect(formatScore(constructScores(items))).toBe(1);
    }
    const items = compareExports(GOLDEN, moved(GOLDEN));
    // Every construct the golden workspace has is counted: pages, rows, blocks, properties, views, threads and comments.
    expect(total(items, "page")).toBe(GOLDEN.pages.filter((p) => p.kind === "page").length);
    expect(total(items, "row")).toBe(5);
    expect(total(items, "database")).toBe(2);
    expect(total(items, "attachment")).toBe(GOLDEN.files.length);
    expect(total(items, "thread")).toBe(3);
    expect(total(items, "comment")).toBe(4);
    expect(total(items, "relation")).toBe(2);
    expect(total(items, "rollup")).toBe(1);
    expect(total(items, "formula")).toBe(3);
    expect(total(items, "view:table")).toBeGreaterThan(0);
    expect(total(items, "column:number")).toBeGreaterThan(0);
    expect(items.every((i) => i.file === "workspace.yaml")).toBe(true);
  });

  it("reads a comment as an import writes it, when told how", () => {
    const line = (c: { authorName: string; body: unknown }) => ({ ...(c.body as object), first: c.authorName });
    const b = moved(GOLDEN);
    const withLines: ReadWorkspace = { ...b, threads: new Map([...b.threads].map(([k, list]) => [k, list.map((t) => ({ ...t, comments: t.comments.map((c) => ({ ...c, body: line(c) })) }))])) };
    expect(failed(compareExports(GOLDEN, withLines))).toEqual({ comment: 4 });
    expect(failed(compareExports(GOLDEN, withLines, { comment: line }))).toEqual({});
  });
});

describe("negative", () => {
  it("fails exactly the constructs that changed: a title, a cell, a formula, an edge, a view, a file and a resolved thread", () => {
    const b = moved(GOLDEN);
    const tasks = b.databases.find((d) => d.properties.some((p) => p.property.type === "formula"))!;
    const projects = b.databases.find((d) => d !== tasks)!;
    const rel = tasks.properties.find((p) => p.property.type === "relation")!.property.id;
    const number = tasks.properties.find((p) => p.property.type === "number")!.property.id;
    const changed: ReadWorkspace = {
      ...b,
      pages: b.pages.map((p, i) => (i === 0 ? { ...p, title: `${p.title}!` } : p)),
      databases: [
        projects,
        {
          ...tasks,
          rows: tasks.rows.map((r, i) => (i === 0 ? { ...r, cells: { ...r.cells, [number]: 999 } } : r)),
          formulas: tasks.formulas.map((f, i) => (i === 0 ? { ...f, source: "1" } : f)),
          edges: tasks.edges.filter((e) => e.propertyId !== rel).concat(tasks.edges.filter((e) => e.propertyId === rel).slice(1)),
          views: tasks.views.map((v) => (v.view.type === "table" ? { ...v, view: { ...v.view, name: "Other" } } : v)),
        },
      ],
      files: b.files.map((f, i) => (i === 0 ? { ...f, attachment: { ...f.attachment, sha256: "0".repeat(64) } } : f)),
      threads: new Map([...b.threads].map(([k, list]) => [k, list.map((t) => (t.resolvedAt === null ? t : { ...t, resolvedAt: null }))])),
    };
    const out = failed(compareExports(GOLDEN, changed));
    expect(out).toEqual({ [GOLDEN.pages[0]!.kind]: 1, "column:number": 1, formula: 1, relation: 1, "view:table": 1, attachment: 1, thread: 1 });
    expect(formatScore(constructScores(compareExports(GOLDEN, changed)))).toBeLessThan(1);
  });

  it("fails what the second is missing: a page and all under it, a database's rows, a thread and its comments", () => {
    const b = moved(GOLDEN);
    const q1 = b.pages.find((p) => p.title === "Q1")!;
    const lost: ReadWorkspace = { ...b, pages: b.pages.filter((p) => p.id !== q1.id), threads: new Map(), bodies: new Map([...b.bodies].filter(([k]) => k !== q1.id)) };
    const out = failed(compareExports(GOLDEN, lost));
    expect(out["page"]).toBeGreaterThanOrEqual(1);
    expect(out["thread"]).toBe(3);
    expect(out["comment"]).toBe(4);
    expect(out["paragraph"]).toBeGreaterThan(0);
  });
});

describe("edge cases", () => {
  it("scores two empty workspaces as nothing to score, and an empty second as everything missing", () => {
    const empty: ReadWorkspace = { ...GOLDEN, pages: [], bodies: new Map(), databases: [], threads: new Map(), files: [] };
    expect(compareExports(empty, empty)).toEqual([]);
    const items = compareExports(GOLDEN, empty);
    expect(items.every((i) => i.outcome === "failed")).toBe(true);
    expect(formatScore(constructScores(items))).toBe(0);
  });

  it("matches pages by place, not by the order they're listed in, and siblings whose keys tie by id", () => {
    const b = moved(GOLDEN);
    const reversed: ReadWorkspace = { ...b, pages: [...b.pages].reverse(), files: [...b.files].reverse() };
    expect(failed(compareExports(GOLDEN, reversed))).toEqual({});
    // Two siblings swapped in place are two pages in the wrong place: each fails.
    const tops = b.pages.filter((p) => p.parentId === null && !p.private).sort((x, y) => (x.sortKey < y.sortKey ? -1 : 1));
    const [first, second] = [tops[0]!, tops[1]!];
    const swapped: ReadWorkspace = { ...b, pages: b.pages.map((p) => (p.id === first.id ? { ...p, sortKey: second.sortKey } : p.id === second.id ? { ...p, sortKey: first.sortKey } : p)) };
    expect(failed(compareExports(GOLDEN, swapped))["page"] ?? 0).toBeGreaterThan(0);
  });

  it("counts a block whose id repeats once, and a person the second doesn't know by the person option", () => {
    const b = moved(GOLDEN);
    const nobody = remapWorkspace(GOLDEN, { newId: (kind, id) => (kind === "property" ? `${PREFIX[kind]}${id.slice(2)}`.slice(0, 63) : `${PREFIX[kind]}${id}`), person: () => null });
    // Mentions of people became names: the second differs where a person was, unless told they aren't there.
    expect(Object.keys(failed(compareExports(GOLDEN, nobody))).length).toBeGreaterThan(0);
    expect(failed(compareExports(GOLDEN, nobody, { person: () => null }))).toEqual({});
    const q1 = b.pages.find((p) => p.title === "Q1")!;
    const body = b.bodies.get(q1.id) as { content: unknown[] };
    const doubled = { ...body, content: [...body.content, body.content[0]] };
    const items = compareExports(GOLDEN, { ...b, bodies: new Map([...b.bodies, [q1.id, doubled]]) });
    expect(failed(items)).toEqual({});
  });
});
