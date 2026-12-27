import { writeWorkspace, type ExportDatabase, type ExportThread } from "@workspace/export/workspace";
import { aid, archiveOf, goldenWorkspace, memorySink, memorySource, pid } from "@workspace/export/workspace/testing";
import { describe, expect, it } from "vitest";
import { OURS_LIMITS, readManifest, readWorkspaceExport } from "./read.ts";

/**
 * Archives someone crafted or broke (docs/design/workspace-export.md, "Trusting nothing in the archive"): each kind of
 * record that doesn't hold is left out and named, and the rest of the export still comes back.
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

const tasks = (change: (d: ExportDatabase) => Record<string, unknown>) => (r: Record<string, unknown>) => (r["id"] === "db_tasks" ? change(r as unknown as ExportDatabase) : r);
const codes = (read: { notes: readonly { code: string }[] }) => read.notes.map((n) => n.code);
const INVALID_UTF8 = new Uint8Array([0xff, 0xfe, 0xfd]);

describe("positive", () => {
  it("reads a manifest with only what it must say, filling in the rest", () => {
    const m = readManifest("format: flat-workspace-export\nversion: 1\nworkspace: {id: w_1, name: W}\nexportedAt: 2026-12-21T00:00:00Z\nexportedBy: {id: u_1, name: U}\n");
    expect(m).toMatchObject({ people: [], leftOut: [], filesLeftOut: [], counts: { pages: 0 }, clock: { now: "2026-12-21T00:00:00Z", zone: "UTC" } });
  });

  it("brings a database whose _exact record is gone back with its rows, and names it", async () => {
    const read = await readWorkspaceExport(archiveOf(editRecords(await files(), "databases", (r) => (r["id"] === "db_projects" ? null : r))));
    const projects = read.databases.find((d) => d.id === "db_projects")!;
    expect(projects.rows.map((r) => r.id)).toEqual(["pr_1", "pr_2"]);
    expect(projects.properties).toEqual([]);
    expect(codes(read)).toContain("database-missing");
  });
});

describe("negative", () => {
  it("leaves out a page that isn't valid, in each way it can't be", async () => {
    const bad = [{ id: "has space" }, { parentId: 7 }, { kind: "folder" }, { title: "x".repeat(2001) }, { icon: "x".repeat(65) }, { sortKey: "not base-62!" }, { private: "yes" }, { createdAt: "soon" }];
    const archive = editRecords(await files(), "pages", (r) => {
      const page = r["page"] as Record<string, unknown>;
      if (page["id"] !== "pg_con") return r;
      return [r, ...bad.map((b, i) => ({ ...r, page: { ...page, id: `pg_bad${i}`, ...b } }))];
    });
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.pages.some((p) => p.id.startsWith("pg_bad") || p.id === "has space")).toBe(false);
    expect(codes(read).filter((c) => c === "page-invalid")).toHaveLength(bad.length);
  });

  it("leaves out properties, formulas and views that aren't valid, or belong elsewhere", async () => {
    const archive = editRecords(
      await files(),
      "databases",
      tasks((d) => ({
        ...d,
        properties: [...d.properties, { position: "z0", property: { id: "not-a-property-id", name: "X", version: 0, deletedAt: null, type: "text" } }, d.properties[0], { position: "z1", property: { id: pid("roll2"), name: "R", version: 0, deletedAt: null, type: "rollup", relationPropertyId: pid("text"), targetPropertyId: pid("text"), aggregate: "count" } }],
        formulas: [...d.formulas, { propertyId: pid("formula"), languageVersion: 1, source: "1", disabled: false }, { propertyId: pid("text"), languageVersion: 1, source: "1", disabled: false }, { propertyId: pid("now"), languageVersion: "one", source: "1", disabled: false }],
        views: [...d.views, { position: "z0", view: { ...d.views[0]!.view, databaseId: "db_projects", id: "v_elsewhere" } }, d.views[0], { position: "z1", view: { id: "v_board2", databaseId: "db_tasks", name: "B", type: "board", filters: [], sorts: [], hiddenPropertyIds: [] } }],
      })),
    );
    const read = await readWorkspaceExport(archiveOf(archive));
    const t = read.databases.find((d) => d.id === "db_tasks")!;
    expect(t.properties.map((p) => p.property.id)).not.toContain("not-a-property-id");
    expect(t.properties.map((p) => p.property.id)).not.toContain(pid("roll2"));
    expect(t.formulas.filter((f) => f.propertyId === pid("formula"))).toHaveLength(1);
    expect(t.views.map((v) => v.view.id)).toEqual(["v_table", "v_board"]);
    expect(codes(read)).toEqual(expect.arrayContaining(["property-invalid", "rollup-invalid", "formula-invalid", "view-invalid"]));
  });

  it("gives a property id two databases claim to the first, and leaves out a database record twice over", async () => {
    const archive = editRecords(await files(), "databases", (r) => {
      if (r["id"] !== "db_projects") return r;
      const d = r as unknown as ExportDatabase;
      return [{ ...r, properties: [...d.properties, { position: "z0", property: { id: pid("text"), name: "Stolen", version: 0, deletedAt: null, type: "text" } }] }, r];
    });
    const read = await readWorkspaceExport(archiveOf(archive));
    // One database keeps the id (the first record read); the other's claim is left out.
    expect(read.databases.filter((d) => d.properties.some((p) => p.property.id === pid("text")))).toHaveLength(1);
    expect(codes(read)).toEqual(expect.arrayContaining(["property-duplicate", "database-invalid"]));
  });

  it("leaves out a value kept from a type change that doesn't hold, and keeps one that does", async () => {
    const archive = editRecords(
      await files(),
      "databases",
      tasks((d) => ({ ...d, rows: d.rows.map((r) => (r.id === "rw_1" ? { ...r, unconverted: { [pid("text")]: { property: { id: pid("other") }, value: 1 }, [pid("number")]: { property: d.properties[1]!.property }, nonsense: 1 } } : r)) })),
    );
    const read = await readWorkspaceExport(archiveOf(archive));
    const t = read.databases.find((d) => d.id === "db_tasks")!;
    expect(t.rows.find((r) => r.id === "rw_1")!.unconverted).toEqual({});
    expect(t.rows.find((r) => r.id === "rw_2")!.unconverted[pid("select")]).toMatchObject({ value: "Someday" });
    expect(codes(read).filter((c) => c === "cell-invalid")).toHaveLength(2);
  });

  it("leaves out a file record that isn't valid, or whose bytes aren't where it says", async () => {
    const archive = editRecords(await files(), "files", (r) => {
      const a = r["attachment"] as Record<string, unknown>;
      if (a["id"] !== aid("file")) return r;
      return [
        { ...r, attachment: { ...a, id: "a_bad" } },
        { ...r, attachment: { ...a, id: aid("outside") }, path: "Plans/Q1.md" },
        { ...r, attachment: { ...a, id: aid("gone") }, path: "_files/00/none.pdf" },
        { ...r, attachment: { ...a, pageId: "pg_elsewhere", id: aid("foreign") } },
        r,
        r,
      ];
    });
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.files.map((f) => f.attachment.id).sort()).toEqual([aid("again"), aid("file"), aid("image")].sort());
    expect(codes(read).filter((c) => c === "file-invalid")).toHaveLength(2);
    expect(codes(read).filter((c) => c === "file-missing")).toHaveLength(3);
  });

  it("leaves out threads and comments that aren't valid, and comments of a page that isn't here", async () => {
    const archive = editRecords(await files(), "comments", (r) => {
      const threads = r["threads"] as ExportThread[];
      const good = threads[0]!;
      const c = good.comments[0]!;
      return [
        {
          ...r,
          threads: [
            ...threads,
            { ...good, id: "th_bad1", blockId: "has space" },
            { ...good, id: "th_bad2", createdAt: "never" },
            { ...good, id: "th_odd", start: 9, end: 2, comments: [{ ...c, id: "cm_ok" }, { ...c, id: "cm_bad1", authorName: 5 }, { ...c, id: "cm_bad2", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(10_001) }] }] } }] },
          ],
        },
        { pageId: "pg_elsewhere", threads },
        { ...r },
      ];
    });
    const read = await readWorkspaceExport(archiveOf(archive));
    const threads = read.threads.get("pg_q1")!;
    expect(threads.map((t) => t.id)).toEqual(["th_1", "th_2", "th_3", "th_odd"]);
    const odd = threads.find((t) => t.id === "th_odd")!;
    expect([odd.start, odd.end]).toEqual([null, null]);
    expect(odd.comments.map((c) => c.id)).toEqual(["cm_ok"]);
    expect(codes(read).filter((c) => c === "comment-invalid")).toHaveLength(4);
    expect(codes(read).filter((c) => c === "comments-invalid")).toHaveLength(2);
  });
});

describe("edge cases", () => {
  it("skips an _exact file that isn't UTF-8, and reads a page from _exact when its Markdown isn't", async () => {
    const archive = await files();
    archive.set("_exact/comments-0001.jsonl", INVALID_UTF8);
    archive.set("Plans/Q1.md", INVALID_UTF8);
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.threads.size).toBe(0);
    expect(codes(read)).toEqual(expect.arrayContaining(["shard-unreadable", "page-file-unreadable"]));
    expect(JSON.stringify(read.bodies.get("pg_q1"))).toContain("Every block");
  });

  it("reads a page from _exact when its edited Markdown is past the reader's limits", async () => {
    const archive = await files();
    archive.set("Plans/index (page).md", enc.encode(`---\nid: pg_index\n---\n\n${"> ".repeat(500)}deep\n`));
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(JSON.stringify(read.bodies.get("pg_index"))).toContain("Not the folder's own page.");
    expect(codes(read)).toEqual(["page-edited-unreadable"]);
  });

  it("treats a page whose hash record is gone as edited, and reads its Markdown", async () => {
    const archive = editRecords(await files(), "hashes", (r) => (r["path"] === "Mine.md" ? null : r));
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(codes(read)).toEqual(["page-edited"]);
    expect(JSON.stringify(read.bodies.get("pg_mine"))).toContain("Only mine.");
  });

  it("says a page's text is too large, rather than reading it", async () => {
    const archive = await files();
    const read = await readWorkspaceExport(archiveOf(archive), { ...OURS_LIMITS, docBytes: 100, threadsPerPage: 1, commentsPerThread: 1 });
    expect(read.bodies.get("pg_q1")).toBeNull();
    expect(codes(read)).toContain("body-too-large");
    expect(read.threads.get("pg_q1")!.length).toBe(1);
    expect(read.threads.get("pg_q1")![0]!.comments.length).toBe(1);
  });

  it("keeps a view whose totals name another database's column, without that total, and says so", async () => {
    const archive = editRecords(await files(), "databases", tasks((d) => ({ ...d, views: d.views.map((v, i) => (i === 0 ? { ...v, view: { ...v.view, columnTotals: { title: "rows", [pid("back")]: "filled" } } } : v)) })));
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.databases.find((d) => d.id === "db_tasks")!.views.map((v) => v.view.columnTotals)).toEqual([{ title: "rows" }, undefined]);
    expect(codes(read)).toEqual(["view-reference-invalid"]);
  });

  it("keeps a view whose widths name another database's column, without that width, and says so", async () => {
    const archive = editRecords(await files(), "databases", tasks((d) => ({ ...d, views: d.views.map((v, i) => (i === 0 ? { ...v, view: { ...v.view, columnWidths: { title: 200, [pid("back")]: 300 } } } : v)) })));
    const read = await readWorkspaceExport(archiveOf(archive));
    expect(read.databases.find((d) => d.id === "db_tasks")!.views.map((v) => v.view.columnWidths)).toEqual([{ title: 200 }, undefined]);
    expect(codes(read)).toEqual(["view-reference-invalid"]);
  });
});
