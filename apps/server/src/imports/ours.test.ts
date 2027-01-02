import { writeWorkspace, type ExportThread } from "@workspace/export/workspace";
import { archiveOf, goldenWorkspace, memorySink, memorySource, pid } from "@workspace/export/workspace/testing";
import { readWorkspaceExport, type ReadWorkspace } from "@workspace/import";
import { describe, expect, it } from "vitest";
import { MAX_COMMENTS_PER_THREAD, MAX_THREADS_PER_PAGE } from "../upload/comments.ts";
import { MAX_OPS, type Op } from "../upload/parse.ts";
import { anchorsAt, jsonToYDoc, MAX_COMMENT_CHARS, MAX_COMMENT_PARAGRAPHS, parseComment, commentLength } from "@workspace/editor";
import * as Y from "yjs";
import { authorLine, cutUnits, newIdFor, planExport, withAuthor } from "./ours.ts";
import { threadOps } from "./write.ts";
import { BATCH_OPS, type Choices, type Left, type Plan, type ThreadWrite } from "./plan.ts";

/**
 * Planning an export's import (decision 0119), without a database: what goes where, in what order, under which ids.
 * apps/server/src/imports/export.test.ts writes it through the API.
 */

async function golden(): Promise<ReadWorkspace> {
  const w = await goldenWorkspace();
  const sink = memorySink(w.bytes);
  await writeWorkspace(memorySource(w), sink);
  return readWorkspaceExport(archiveOf(sink.files));
}
const read = await golden();

const choices = (over: Partial<Choices["destination"]> = {}, people: string[] = ["u_ada"]): Choices => ({
  databases: {},
  destination: { workspaceId: "w_dest", parentId: null, scope: "workspace", afterKey: "b0", ...over },
  ours: { people, privateAfterKey: "m0" },
});
const opsOf = (plan: Plan): Op[] => plan.batches.flatMap((b) => b.ops);
const pageOps = (plan: Plan) => opsOf(plan).filter((o) => o.table === "page");
const id = newIdFor("j_test_0000000000000000");
const pageOf = (plan: Plan, archiveId: string) => pageOps(plan).find((o) => o.id === id("page", archiveId))!;
const threadsOf = (plan: Plan) => plan.batches.flatMap((b) => b.threads ?? []);
/** A thread's or comment's id is its job's, its rank, then its own hash: the hash says which one it is. */
const whose = (newId: string) => newId.slice(-10);

describe("positive", () => {
  it("writes every page after its parent, Private pages into the importer's Private section, the rest where the import goes", () => {
    const plan = planExport("j_test_0000000000000000", read, choices());
    const written = new Set<string>();
    for (const o of pageOps(plan)) {
      const parent = o.data["parent_id"] as string | null;
      expect(parent === null || written.has(parent), `${o.id} after its parent`).toBe(true);
      written.add(o.id);
    }
    expect(written.size).toBe(read.pages.length);
    expect(pageOf(plan, "pg_mine").data).toMatchObject({ scope: "private", parent_id: null, sort_key: "m1" });
    expect(pageOf(plan, "pg_plans").data).toMatchObject({ scope: "workspace", parent_id: null, workspace_id: "w_dest", icon: "📋" });
    expect(pageOf(plan, "pg_q1").data).toMatchObject({ scope: "workspace", parent_id: id("page", "pg_plans"), sort_key: "a0" });
    expect(pageOf(plan, "rw_1").data).toMatchObject({ kind: "row", parent_id: id("page", "db_tasks") });
    // The tops go after what's there, in the export's order; the Private page isn't among them.
    expect(plan.top.map((t) => t.title)).toEqual(["Plans", "Notes", "notes", "a: b # c\n--- [x]", "", "Réunion 🚀 دفتر", "Tasks", "Projects"]);
    expect(plan.top.map((t) => pageOps(plan).find((o) => o.id === t.id)!.data["sort_key"])).toEqual(["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"]);
    expect(plan.counts).toEqual({ pages: read.pages.filter((p) => p.kind === "page").length, databases: 2, rows: 5, attachments: 3 });
  });

  it("writes databases after every page: properties with relations, rollups and formulas after the rest, then formulas, cells, edges, views", () => {
    const plan = planExport("j_test_0000000000000000", read, choices());
    const tables = opsOf(plan).map((o) => (o.op === "PATCH" ? `delete ${o.table}` : o.table));
    const last = (t: string) => tables.lastIndexOf(t as never);
    const first = (t: string) => tables.indexOf(t as never);
    expect(last("page")).toBeLessThan(first("database_property"));
    expect(last("database_property")).toBeLessThan(first("formula_definition"));
    expect(last("formula_definition")).toBeLessThan(first("row_values"));
    expect(last("row_values")).toBeLessThan(first("relation_edge"));
    expect(last("relation_edge")).toBeLessThan(first("database_view"));
    // A property the export had deleted is made live, and deleted once everything that names it is written.
    expect(last("database_view")).toBeLessThan(first("delete database_property"));
    const deleted = opsOf(plan).filter((o) => o.op === "PATCH");
    expect(deleted.map((o) => [o.id, (o.data["property"] as { deletedAt: string | null }).deletedAt !== null])).toEqual([[id("property", "p_old0000000000000000000"), true]]);
    expect((opsOf(plan).find((o) => o.op === "PUT" && o.id === deleted[0]!.id)!.data["property"] as { deletedAt: unknown }).deletedAt).toBeNull();
    const types = opsOf(plan).filter((o) => o.table === "database_property" && o.op === "PUT").map((o) => (o.data["property"] as { type: string }).type);
    const rank = (t: string) => ({ relation: 1, formula: 2, rollup: 3 })[t] ?? 0;
    expect(types).toEqual([...types].sort((a, b) => rank(a) - rank(b)));
    // Rollups name a relation: the relation comes first. Formulas' definitions name properties: they come after all.
    expect(types.indexOf("rollup")).toBeGreaterThan(types.lastIndexOf("relation"));
    expect(opsOf(plan).filter((o) => o.table === "relation_edge")).toHaveLength(3);
  });

  it("writes comments with the page they're on, each reply opening with who wrote it and when", () => {
    const plan = planExport("j_test_0000000000000000", read, choices());
    const q1 = id("page", "pg_q1");
    const batch = plan.batches.find((b) => b.ops.some((o) => o.id === q1))!;
    expect((batch.threads ?? []).map((t) => [t.pageId, t.blockId, t.start, t.end, t.resolvedAt !== null])).toEqual([
      [q1, "b_p1", 0, 4, true],
      [q1, "b_last", 15, 20, false],
      // A thread on the page as a whole is kept on its first block.
      [q1, "b_h", null, null, false],
    ]);
    const first = batch.threads![0]!.comments[0]!.body as { content: Array<{ content: Array<{ text: string }> }> };
    expect(first.content[0]!.content[0]!.text).toBe("Ada Lovelace, 1 December 2026 10:00 UTC");
    expect(first.content.length).toBeGreaterThan(1);
  });

  it("makes every id new, the same for the same job and different for another", () => {
    const a = planExport("j_test_0000000000000000", read, choices());
    const b = planExport("j_other_000000000000000", read, choices());
    expect(JSON.stringify(planExport("j_test_0000000000000000", read, choices()))).toBe(JSON.stringify(a));
    const archive = new Set([...read.pages.map((p) => p.id), ...read.databases.flatMap((d) => d.properties.map((p) => p.property.id))]);
    for (const o of opsOf(a)) expect(archive.has(o.id), o.id).toBe(false);
    const ids = new Set(opsOf(a).map((o) => o.id));
    expect(opsOf(b).some((o) => ids.has(o.id))).toBe(false);
  });
});

describe("negative", () => {
  it("leaves out a relation, the rollup over it, its edges and the filters on it when its databases land in different sections", () => {
    const moved: ReadWorkspace = { ...read, pages: read.pages.map((p) => (p.id === "db_projects" ? { ...p, private: true } : p)) };
    const plan = planExport("j_test_0000000000000000", moved, choices());
    expect(pageOf(plan, "db_projects").data).toMatchObject({ scope: "private" });
    expect(pageOf(plan, "pr_1").data).toMatchObject({ scope: "private" });
    const props = opsOf(plan).filter((o) => o.table === "database_property").map((o) => (o.data["property"] as { type: string }).type);
    expect(props).not.toContain("relation");
    expect(props).not.toContain("rollup");
    expect(opsOf(plan).filter((o) => o.table === "relation_edge")).toEqual([]);
    for (const v of opsOf(plan).filter((o) => o.table === "database_view")) {
      const named = JSON.stringify(v.data["view"]);
      expect(named).not.toContain(id("property", "p_rel0000000000000000000"));
    }
    expect(plan.left.filter((l) => l.why.includes("another section")).map((l) => l.path).sort()).toEqual(["Projects", "Projects", "Tasks"]);
  });

  it("leaves out a thread on a page with no block to anchor it to, and says so", () => {
    const thread: ExportThread = { id: "th_x", blockId: null, start: null, end: null, quote: "", createdAt: "2026-12-01T10:00:00.000Z", resolvedAt: null, comments: [] };
    const bare: ReadWorkspace = { ...read, bodies: new Map([...read.bodies].filter(([k]) => k !== "pg_notes1")), threads: new Map([...read.threads, ["pg_notes1", [thread]]]) };
    const plan = planExport("j_test_0000000000000000", bare, choices());
    expect(threadsOf(plan).map((t) => whose(t.id))).not.toContain(whose(id("thread", "th_x")));
    expect(threadsOf(plan).length).toBe([...read.threads.values()].flat().length);
    expect(plan.left).toContainEqual({ path: "Notes", what: "page", why: "a comment thread on a page with nothing to anchor it to" });
  });

  it("cuts a reply with no room for its author's line to plain text, and reads one that isn't a comment as empty", () => {
    const long = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(10_000) }] }] };
    const cut = withAuthor(long, "Ada, 1 December 2026 10:00 UTC");
    expect(cut.cut).toBe(true);
    const texts = (cut.body as { content: Array<{ content: Array<{ text: string }> }> }).content.map((p) => p.content[0]!.text);
    expect(texts[0]).toBe("Ada, 1 December 2026 10:00 UTC");
    expect(texts[0]!.length + 1 + texts[1]!.length).toBeLessThanOrEqual(10_000);
    expect(texts[1]!.endsWith("…")).toBe(true);
    expect(withAuthor({ type: "doc", content: [{ type: "nonsense" }] }, "Ada")).toEqual({ body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ada" }] }] }, cut: false });
  });
});

describe("edge cases", () => {
  it("gives threads and comments ids that sort as they were written, as they share a time when written together", () => {
    // Reversed in the archive, and with later replies first: the order is their times', not the archive's.
    const [pageId, list] = [...read.threads].find(([, l]) => l.some((t) => t.comments.length > 1))!;
    const reversed = { ...read, threads: new Map([...read.threads, [pageId, [...list].reverse().map((t) => ({ ...t, comments: [...t.comments].reverse() }))]]) };
    const threads = threadsOf(planExport("j_test_0000000000000000", reversed, choices()));
    const sorted = <T,>(xs: readonly T[]) => [...xs].sort();
    for (const t of threads) expect(t.comments.map((c) => c.id)).toEqual(sorted(t.comments.map((c) => c.id)));
    const two = threads.find((t) => t.comments.length > 1)!;
    expect(two.comments.map((c) => c.body).map((b) => JSON.stringify(b))[0]).toContain("Why bold?");
    const ids = threads.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((x) => x.length <= 64)).toBe(true);
    // An id `order` doesn't know comes after every one it does.
    const late = newIdFor("j_test_0000000000000000", new Map([["thread:a", 0]]));
    expect(late("thread", "a") < late("thread", "b")).toBe(true);
    expect(late("comment", "a")).not.toBe(late("thread", "a"));
  });

  it("puts everything, Private pages too, under the destination when the import goes into a Private section", () => {
    const plan = planExport("j_test_0000000000000000", read, choices({ scope: "private", parentId: "p_mine_here", afterKey: null }));
    for (const o of pageOps(plan)) expect(o.data["scope"]).toBe("private");
    expect(pageOf(plan, "pg_mine").data).toMatchObject({ parent_id: "p_mine_here" });
    expect(plan.top.map((t) => t.title)).toContain("Mine");
  });

  it("keeps the first threads a page may have and the first replies a thread may have, oldest first, and says how many it left", () => {
    const at = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
    const reply = (i: number) => ({ id: `c_${i}`, authorId: null, authorName: "", createdAt: at(MAX_COMMENTS_PER_THREAD + 5 - i), editedAt: null, body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `r${i}` }] }] } });
    const big: ExportThread = { id: "th_big", blockId: "b_p1", start: null, end: null, quote: "", createdAt: at(0), resolvedAt: null, comments: Array.from({ length: MAX_COMMENTS_PER_THREAD + 2 }, (_, i) => reply(i)) };
    // Newest first in the archive: the four newest are the ones left out, wherever they're listed.
    const many = Array.from({ length: MAX_THREADS_PER_PAGE + 3 }, (_, i): ExportThread => ({ ...big, id: `th_${i}`, createdAt: at(MAX_THREADS_PER_PAGE + 3 - i), comments: [] }));
    const loaded: ReadWorkspace = { ...read, threads: new Map([["pg_q1", [...many, big]]]) };
    const plan = planExport("j_test_0000000000000000", loaded, choices());
    const threads = threadsOf(plan);
    expect(threads).toHaveLength(MAX_THREADS_PER_PAGE);
    expect(whose(threads[0]!.id)).toBe(whose(id("thread", "th_big")));
    const keptIds = new Set(threads.map((t) => whose(t.id)));
    expect([0, 1, 2, 3].map((i) => keptIds.has(whose(id("thread", `th_${i}`))))).toEqual([false, false, false, false]);
    expect(keptIds.has(whose(id("thread", "th_4")))).toBe(true);
    const kept = threads[0]!.comments;
    expect(kept).toHaveLength(MAX_COMMENTS_PER_THREAD);
    // Oldest first: the last replies in the list were made first. An author with no name is "Someone".
    expect((kept[0]!.body as { content: Array<{ content: Array<{ text: string }> }> }).content.map((p) => p.content[0]!.text)).toEqual(["Someone, 1 January 2026 00:00 UTC", `r${MAX_COMMENTS_PER_THREAD + 1}`]);
    expect(plan.left).toContainEqual({ path: "Q1", what: "page", why: `4 of its comment threads: a page has at most ${MAX_THREADS_PER_PAGE}` });
    expect(plan.left).toContainEqual({ path: "Q1", what: "page", why: `2 replies in one thread: a thread has at most ${MAX_COMMENTS_PER_THREAD}` });
  });

  it("keeps batches within their size, and puts a page's threads after it, one thread alone in a batch when it's that big", () => {
    const plan = planExport("j_test_0000000000000000", read, choices());
    const sizeOf = (b: Plan["batches"][number]) => b.ops.length + (b.threads ?? []).reduce((n, t) => n + 1 + t.comments.length + (t.resolvedAt === null ? 0 : 1), 0);
    for (const b of plan.batches) expect(sizeOf(b)).toBeLessThanOrEqual(BATCH_OPS);
    const comments = Array.from({ length: MAX_COMMENTS_PER_THREAD }, (_, i) => ({ id: `c_${i}`, authorId: null, authorName: "A", createdAt: "2026-12-01T10:00:00.000Z", editedAt: null, body: { type: "doc", content: [] } }));
    const t = (n: number): ExportThread => ({ id: `th_${n}`, blockId: "b_p1", start: null, end: null, quote: "", createdAt: "2026-12-01T10:00:00.000Z", resolvedAt: "2026-12-02T00:00:00.000Z", comments });
    const heavy = planExport("j_test_0000000000000000", { ...read, threads: new Map([["pg_q1", [1, 2, 3].map(t)]]) }, choices());
    const at = heavy.batches.findIndex((b) => b.ops.some((o) => o.id === id("page", "pg_q1")));
    const holding = heavy.batches.map((b, i) => [i, (b.threads ?? []).length] as const).filter(([, n]) => n > 0);
    // Each full thread (502 operations) is a batch of its own, after the page's; none is ever past what an upload takes.
    expect(holding.map(([, n]) => n)).toEqual([1, 1, 1]);
    for (const [i] of holding) {
      expect(i).toBeGreaterThan(at);
      expect(heavy.batches[i]!.ops).toEqual([]);
      expect(sizeOf(heavy.batches[i]!)).toBe(MAX_COMMENTS_PER_THREAD + 2);
    }
    for (const b of heavy.batches) expect(sizeOf(b)).toBeLessThanOrEqual(Math.max(BATCH_OPS, MAX_COMMENTS_PER_THREAD + 2));
    expect(MAX_COMMENTS_PER_THREAD + 2).toBeLessThanOrEqual(MAX_OPS);
  });

  it("names a comment's author and time in UTC, whatever the server's zone, and blank names as someone", () => {
    expect(authorLine("  Lin  ", "2026-03-03T23:59:00.000Z")).toBe("Lin, 3 March 2026 23:59 UTC");
    expect(authorLine(" ", "2026-12-31T00:00:00.000Z")).toBe("Someone, 31 December 2026 00:00 UTC");
  });

  it("plans nothing but what an empty export holds", () => {
    const empty: ReadWorkspace = { ...read, pages: [], bodies: new Map(), databases: [], threads: new Map(), files: [], notes: [] };
    expect(planExport("j_test_0000000000000000", empty, choices())).toEqual({ batches: [], left: [], counts: { pages: 0, databases: 0, rows: 0, attachments: 0 }, changes: { unchanged: 0, pages: 0, rows: 0 }, top: [] });
  });
});

/** The golden workspace with one change to its pages, databases or threads. */
const changed = (over: Partial<ReadWorkspace>): ReadWorkspace => ({ ...read, ...over });
const database = (archiveId: string) => read.databases.find((d) => d.id === archiveId)!;
const textOfDoc = (body: unknown) => (body as { content: Array<{ content?: Array<{ text: string }> }> }).content.map((p) => (p.content ?? []).map((t) => t.text).join(""));

describe("edge cases", () => {
  it("writes a link a two-way relation holds on both sides once, as the server writes the other side itself", () => {
    // A link made one way, then again from the other side once the relation became two-way: both are in the export.
    const projects = database("db_projects");
    const twice = changed({ databases: read.databases.map((d) => (d === projects ? { ...d, edges: [{ id: "e_back", propertyId: pid("back"), fromRow: "pr_1", toRow: "rw_1" }, { id: "e_new", propertyId: pid("back"), fromRow: "pr_2", toRow: "rw_1" }] } : d)) });
    const edges = opsOf(planExport("j_test_0000000000000000", twice, choices())).filter((o) => o.table === "relation_edge").map((o) => o.id);
    // e_1 (rw_1 → pr_1) and e_back (pr_1 → rw_1) are one link: whichever comes first is written. e_new is a new one.
    expect(edges).toHaveLength(4);
    expect(edges).toEqual(expect.arrayContaining(["e_2", "e_3", "e_new"].map((e) => id("edge", e))));
    expect(["e_1", "e_back"].filter((e) => edges.includes(id("edge", e)))).toHaveLength(1);
  });

  it("puts a Private page under a workspace parent into the importer's Private section, and keeps a child of a Private page Private", () => {
    const mixed = changed({ pages: read.pages.map((p) => (p.id === "pg_q1" ? { ...p, private: true } : p.id === "pg_mine" ? p : p)) });
    const plan = planExport("j_test_0000000000000000", mixed, choices());
    expect(pageOf(plan, "pg_q1").data).toMatchObject({ scope: "private", parent_id: null });
    const mine = read.pages.find((p) => p.id === "pg_mine")!;
    const child = { ...read.pages.find((p) => p.parentId === "pg_q1" || p.id === "pg_q1")!, id: "pg_child", parentId: "pg_mine", private: false, title: "Child" };
    const nested = planExport("j_test_0000000000000000", changed({ pages: [...read.pages, child] }), choices());
    expect(mine.private).toBe(true);
    expect(pageOf(nested, "pg_child").data).toMatchObject({ scope: "private", parent_id: id("page", "pg_mine") });
  });

  it("empties a formula and leaves a board out when they name a relation left out, and unhides nothing it can't show", () => {
    // Projects in the importer's Private section, Tasks in the workspace: the relation between them is left out.
    const tasks = database("db_tasks");
    const split = changed({
      pages: read.pages.map((p) => (p.id === "db_projects" ? { ...p, private: true } : p)),
      databases: read.databases.map((d) =>
        d === tasks
          ? {
              ...d,
              formulas: d.formulas.map((f) => (f.propertyId === pid("formula") ? { ...f, source: `LEN([#${pid("rel")}])` } : f)),
              views: [
                ...d.views.map((v) => (v.view.type === "table" ? { ...v, view: { ...v.view, hiddenPropertyIds: [pid("rel"), pid("url")] } } : v)),
                { position: "z9", view: { id: "v_byrel", databaseId: "db_tasks", name: "By project", type: "board" as const, filters: [], sorts: [], groupByPropertyId: pid("rel"), hiddenPropertyIds: [] } },
              ],
            }
          : d,
      ),
    });
    const plan = planExport("j_test_0000000000000000", split, choices());
    const ops = opsOf(plan);
    const formula = ops.find((o) => o.table === "formula_definition" && o.id === id("property", pid("formula")))!;
    expect(formula.data["source"]).toBe("");
    expect(ops.find((o) => o.table === "formula_definition" && o.id === id("property", pid("now")))!.data["source"]).toBe("YEAR(TODAY())");
    const views = ops.filter((o) => o.table === "database_view");
    expect(views.map((v) => (v.data["view"] as { name: string }).name)).not.toContain("By project");
    for (const v of views) expect(JSON.stringify(v.data["view"])).not.toContain(id("property", pid("rel")));
    expect(views.map((v) => (v.data["view"] as { columnWidths?: object }).columnWidths)).toContainEqual({ title: 340, [id("property", pid("text"))]: 420 });
    expect(views.map((v) => (v.data["view"] as { columnTotals?: object }).columnTotals)).toContainEqual({ title: "rows", [id("property", pid("number"))]: "sum" });
    expect(views.some((v) => ((v.data["view"] as { hiddenPropertyIds?: string[] }).hiddenPropertyIds ?? []).includes(id("property", pid("url"))))).toBe(true);
    expect(plan.left).toContainEqual({ path: "Tasks", what: "database", why: "a formula named a property that was left out, so it comes back empty" });
    expect(plan.left).toContainEqual({ path: "Tasks", what: "database", why: 'the view "By project" was grouped by a property that was left out, so it was left out too' });
  });

  it("cuts by the units the limits count, never inside a character, and keeps a reply whole that only had too many paragraphs", () => {
    expect(cutUnits("ab😀", 3)).toBe("ab");
    expect(cutUnits("ab😀", 4)).toBe("ab😀");
    expect(cutUnits("abc", 0)).toBe("");
    const line = "Ada, 1 December 2026 10:00 UTC";
    const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    // 5,000 emoji are 10,000 units: with the line, too long, and cut within the limit.
    const emoji = withAuthor({ type: "doc", content: [para("😀".repeat(5000))] }, line);
    expect(emoji.cut).toBe(true);
    expect(commentLength(parseComment(emoji.body))).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    // Exactly the room the line leaves is kept as it was; one more is cut.
    const room = MAX_COMMENT_CHARS - line.length;
    const whole = withAuthor({ type: "doc", content: [para("x".repeat(room))] }, line);
    expect([whole.cut, textOfDoc(whole.body)]).toEqual([false, [line, "x".repeat(room)]]);
    const over = withAuthor({ type: "doc", content: [para("x".repeat(room + 1))] }, line);
    expect(over.cut).toBe(true);
    expect(commentLength(parseComment(over.body))).toBeLessThanOrEqual(MAX_COMMENT_CHARS);
    // As many paragraphs as a comment may have: with the line, one too many, so they're joined, and nothing is lost.
    const full = withAuthor({ type: "doc", content: Array.from({ length: MAX_COMMENT_PARAGRAPHS }, (_, i) => para(`p${i}`)) }, line);
    expect(full.cut).toBe(false);
    expect(textOfDoc(full.body)[1]).toBe(Array.from({ length: MAX_COMMENT_PARAGRAPHS }, (_, i) => `p${i}`).join(" "));
  });

  it("writes a thread's operations: anchored where it can be, on its whole block where it can't, quotes cut, resolved last", () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_a" }, content: [{ type: "text", text: "hello" }] }] })));
    const bodies = new Map([["pg_1", Y.encodeStateAsUpdate(doc)]]);
    const thread = (over: Partial<ThreadWrite>): ThreadWrite => ({ id: "t_1", pageId: "pg_1", title: "Page", blockId: "b_a", start: 0, end: 5, quote: "hello", resolvedAt: null, comments: [{ id: "c_1", body: {} }], ...over });
    const left: Left[] = [];
    const ops = threadOps(
      [
        thread({ resolvedAt: "2026-12-02T00:00:00.000Z" }),
        thread({ id: "t_2", start: 2, end: 99 }),
        thread({ id: "t_3", blockId: "b".repeat(65) }),
        thread({ id: "t_4", quote: `${"q".repeat(499)}😀tail` }),
        thread({ id: "t_5", pageId: "pg_none" }),
      ],
      bodies,
      left,
    );
    expect(ops.map((o) => [o.op, o.table, o.id])).toEqual([
      ["PUT", "comment_thread", "t_1"],
      ["PUT", "comment", "c_1"],
      ["PATCH", "comment_thread", "t_1"],
      ["PUT", "comment_thread", "t_2"],
      ["PUT", "comment", "c_1"],
      ["PUT", "comment_thread", "t_4"],
      ["PUT", "comment", "c_1"],
      ["PUT", "comment_thread", "t_5"],
      ["PUT", "comment", "c_1"],
    ]);
    const data = (i: number) => ops[i]!.data as { anchor_start: string | null; anchor_end: string | null; quote: string };
    expect(data(0).anchor_start).toBe(anchorsAt(doc, [{ blockId: "b_a", start: 0, end: 5 }])[0]!.start);
    // Past the block's end: the whole block. A block id too long: left out and said. A page with no body: the whole block.
    expect([data(3).anchor_start, data(3).anchor_end]).toEqual([null, null]);
    expect(left).toEqual([{ path: "Page", what: "page", why: "a comment thread on a block whose id is too long to keep" }]);
    expect(data(5).quote).toBe("q".repeat(499));
    expect([data(7).anchor_start, data(7).anchor_end]).toEqual([null, null]);
    expect(ops[2]!.data).toEqual({ resolved_at: "2026-12-02T00:00:00.000Z" });
  });

  it("orders threads and comments by when they were written, not as listed nor by their ids", () => {
    const at = (s: number) => new Date(Date.UTC(2026, 11, 1) + s * 1000).toISOString();
    const c = (cid: string, s: number) => ({ id: cid, authorId: null, authorName: "A", createdAt: at(s), editedAt: null, body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: cid }] }] } });
    const t = (tid: string, s: number, comments: ReturnType<typeof c>[]): ExportThread => ({ id: tid, blockId: "b_p1", start: null, end: null, quote: "", createdAt: at(s), resolvedAt: null, comments });
    // Listed b, c, a; written a (1), b (2), c (3); ids sort c < a < b. Replies likewise.
    const threads = [t("th_b", 2, [c("cm_z", 30), c("cm_x", 10), c("cm_y", 20)]), t("th_c", 3, []), t("th_a", 1, [])];
    const plan = planExport("j_test_0000000000000000", changed({ threads: new Map([["pg_q1", threads]]) }), choices());
    const written = threadsOf(plan);
    const byId = [...written].sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(byId.map((w) => whose(w.id))).toEqual(["th_a", "th_b", "th_c"].map((x) => whose(id("thread", x))));
    const replies = written.find((w) => whose(w.id) === whose(id("thread", "th_b")))!.comments;
    expect([...replies].sort((a, b) => (a.id < b.id ? -1 : 1)).map((r) => textOfDoc(r.body)[1])).toEqual(["cm_x", "cm_y", "cm_z"]);
    // An id it has no place for sorts after every one it has.
    const late = newIdFor("j_test_0000000000000000", new Map([["thread:a", 0]]));
    expect(late("thread", "a") < late("thread", "b")).toBe(true);
  });
});

/** The same choices, saved by a server that gives rows ids in their order (decision 0211). */
const inOrder = (over: Partial<Choices["destination"]> = {}): Choices => {
  const c = choices(over);
  return { ...c, ours: { ...c.ours!, rowsInOrder: true } };
};
const JOB = "j_test_0000000000000000";
const rowPage = (rowId: string, databaseId: string, sortKey: string) => ({ ...read.pages.find((p) => p.id === "rw_3")!, id: rowId, parentId: databaseId, sortKey, title: rowId });
/** A plan's rows by the name they had in the archive, as they're written: their pages, then their cells. */
const rowsWritten = (plan: Plan, databaseId?: string) => {
  const pages = pageOps(plan).filter((o) => o.data["kind"] === "row" && (databaseId === undefined || o.data["parent_id"] === id("page", databaseId)));
  const ids = new Set(pages.map((o) => o.id));
  return { ids: pages.map((o) => o.id), titles: pages.map((o) => o.data["title"]), cells: opsOf(plan).filter((o) => o.table === "row_values" && ids.has(o.id)).map((o) => o.id) };
};

describe("positive", () => {
  it("gives each database's rows ids in the order the app shows them, writing pages and cells in it, across batches", () => {
    // Ids in the archive run the other way from the rows' order, as they might from people adding rows.
    const count = BATCH_OPS + 20;
    const names = Array.from({ length: count }, (_, n) => `rw_x${String(count - n).padStart(4, "0")}`);
    const tasks = database("db_tasks");
    const more = changed({
      pages: [...read.pages, ...names.map((n, i) => rowPage(n, "db_tasks", `b${String(i).padStart(4, "0")}`))].sort((a, b) => (a.id < b.id ? -1 : 1)),
      databases: read.databases.map((d) => (d === tasks ? { ...d, rows: [...d.rows, ...names.map((n, i) => ({ id: n, cells: { [pid("number")]: i }, unconverted: {} }))].sort((a, b) => (a.id < b.id ? -1 : 1)) } : d)),
    });
    const plan = planExport(JOB, more, inOrder());
    const rows = rowsWritten(plan, "db_tasks");
    expect(rows.titles).toEqual(["Fix the login", "Write docs", "", ...names]);
    expect([...rows.ids].sort()).toEqual(rows.ids);
    expect(rows.cells).toEqual(rows.ids);
    for (const rowId of rows.ids) expect(rowId).toMatch(/^p[A-Za-z0-9_-]{22}$/);
    // The cells written with an id are that row's own.
    const numbers = opsOf(plan).filter((o) => o.table === "row_values" && rows.ids.slice(3).includes(o.id)).map((o) => (o.data["cells"] as Record<string, unknown>)[id("property", pid("number"))]);
    expect(numbers).toEqual(names.map((_, i) => i));
  });

  it("plans the same but for the rows' ids: every link, edge, filter, body and comment names the row it did", () => {
    // A link and a filter to a row, and a comment on one, besides the golden workspace's edges.
    const tasks = database("db_tasks");
    const thread: ExportThread = { ...read.threads.get("pg_q1")![1]!, id: "th_row", blockId: "b_r1" };
    const full = changed({
      bodies: new Map([...read.bodies, ["pg_q1", { type: "doc", content: [{ type: "pageLink", attrs: { id: "b_l", pageId: "rw_2" } }, ...(read.bodies.get("pg_q1") as { content: unknown[] }).content] }]]),
      databases: read.databases.map((d) => (d === tasks ? { ...d, views: d.views.map((v, i) => (i === 0 ? { ...v, view: { ...v.view, filters: [{ propertyId: pid("rel"), operator: "contains" as const, value: ["pr_2"] }] } } : v)) } : d)),
      threads: new Map([...read.threads, ["rw_1", [thread]]]),
    });
    const before = planExport(JOB, full, choices());
    const after = planExport(JOB, full, inOrder());
    const were = rowsWritten(before).ids;
    const are = rowsWritten(after).ids;
    expect(are).toHaveLength(5);
    expect(are.some((r) => were.includes(r))).toBe(false);
    // Hashes follow from the ids, and so differ.
    let text = JSON.stringify({ ...after, batches: after.batches.map((b) => ({ ...b, ops: b.ops.map(({ hash: _, ...o }) => o) })) });
    const named = are.map((r) => text.split(r).length - 1);
    for (const [i, r] of are.entries()) text = text.replaceAll(r, were[i]!);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify({ ...before, batches: before.batches.map((b) => ({ ...b, ops: b.ops.map(({ hash: _, ...o }) => o) })) })));
    // Each is named by more than its own page and cells (two ids and two operations'), so there was something to get wrong.
    expect(named.filter((n) => n > 4).length).toBeGreaterThanOrEqual(4);
  });
});

describe("negative", () => {
  it("plans a job an older server started as it did, so what it wrote is still named", () => {
    const plan = planExport(JOB, read, choices());
    expect([...rowsWritten(plan).ids].sort()).toEqual(["pr_1", "pr_2", "rw_1", "rw_2", "rw_3"].map((r) => id("page", r)).sort());
  });

  it("leaves the ids of pages and databases as they were, and gives no row of another job's, or of another database", () => {
    const plan = planExport(JOB, read, inOrder());
    const others = pageOps(plan).filter((o) => o.data["kind"] !== "row").map((o) => o.id);
    expect(others).toEqual(pageOps(planExport(JOB, read, choices())).filter((o) => o.data["kind"] !== "row").map((o) => o.id));
    const mine = rowsWritten(plan).ids;
    const theirs = rowsWritten(planExport("j_other_000000000000000", read, inOrder())).ids;
    expect(new Set([...mine, ...theirs]).size).toBe(10);
    expect(new Set([...mine, ...theirs].map((r) => r.slice(0, 9))).size).toBe(4);
    expect(new Set([...mine, ...theirs].map((r) => r.slice(15))).size).toBe(10);
  });
});

describe("edge cases", () => {
  it("orders rows that share a sort key by the ids they had, whatever order the archive lists them in", () => {
    const names = ["rw_c", "rw_a", "rw_b"];
    const tasks = database("db_tasks");
    const more = changed({
      pages: [...names.map((n) => rowPage(n, "db_tasks", "b0")), ...read.pages],
      databases: read.databases.map((d) => (d === tasks ? { ...d, rows: [...names.map((n) => ({ id: n, cells: {}, unconverted: {} })), ...d.rows] } : d)),
    });
    const rows = rowsWritten(planExport(JOB, more, inOrder()), "db_tasks");
    expect(rows.titles).toEqual(["Fix the login", "Write docs", "", "rw_a", "rw_b", "rw_c"]);
    expect(rows.cells).toEqual(rows.ids);
  });

  it("plans a database with no rows, and one with a single row", () => {
    const without = (gone: readonly string[]) =>
      changed({ pages: read.pages.filter((p) => !gone.includes(p.id)), databases: read.databases.map((d) => ({ ...d, rows: d.rows.filter((r) => !gone.includes(r.id)), edges: d.edges.filter((e) => !gone.includes(e.fromRow) && !gone.includes(e.toRow)) })) });
    const plan = planExport(JOB, without(["pr_1", "pr_2", "rw_1", "rw_3"]), inOrder());
    expect(rowsWritten(plan, "db_projects")).toEqual({ ids: [], titles: [], cells: [] });
    const one = rowsWritten(plan, "db_tasks");
    expect(one.titles).toEqual(["Write docs"]);
    expect(one.cells).toEqual(one.ids);
  });
});
