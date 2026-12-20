import { parseDoc } from "@workspace/editor";
import { keepExported, MANIFEST, withinExport, writeWorkspace, type ExportDatabase, type ExportThread } from "@workspace/export/workspace";
import { aid, archiveOf, goldenWorkspace, memorySink, memorySource, pid, type Workspace } from "@workspace/export/workspace/testing";
import { describe, expect, it } from "vitest";
import { exportRoot, ExportFormatError, OURS_LIMITS, readManifest, readWorkspaceExport, type ReadWorkspace } from "./read.ts";

/**
 * The whole-workspace export read back (docs/design/workspace-export.md, "Importing it back" and "Fidelity"): the
 * golden workspace, exported, read and exported again, must come back exactly; an archive someone edited or crafted
 * comes back with what doesn't hold left out and noted, never written as it came.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

async function exported(w?: Workspace) {
  const workspace = w ?? (await goldenWorkspace());
  const sink = memorySink(workspace.bytes);
  await writeWorkspace(memorySource(workspace), sink);
  return { workspace, files: sink.files };
}

/** The workspace a read gives, as a source again, with the archive's file bytes. */
function asWorkspace(read: ReadWorkspace, files: ReadonlyMap<string, Uint8Array>, root = ""): Workspace {
  return {
    workspace: read.manifest.workspace,
    exportedAt: read.manifest.exportedAt,
    exporter: read.manifest.exportedBy,
    people: read.manifest.people,
    pages: read.pages,
    bodies: read.bodies,
    databases: read.databases,
    threads: read.threads,
    attachments: read.files.map((f) => f.attachment),
    bytes: new Map(read.files.map((f) => [f.attachment.id, files.get(root + f.path) ?? files.get(f.path)!])),
  };
}

const normal = (doc: unknown) => (doc === null || doc === undefined ? null : parseDoc(doc).toJSON());
const byId = <T extends { id: string }>(list: readonly T[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
/** A page's body as the export writes it: links to what it doesn't hold made text. */
const written = (w: Workspace, id: string) => {
  const body = w.bodies.get(id);
  const pages = new Set(w.pages.map((p) => p.id));
  const files = new Set(w.attachments.filter((a) => pages.has(a.pageId)).map((a) => a.id));
  return body === null || body === undefined ? null : normal(withinExport(body, pages, files));
};

/** A copy of `files` with one file's text changed. */
function edit(files: ReadonlyMap<string, Uint8Array>, path: string, change: (text: string) => string): Map<string, Uint8Array> {
  const copy = new Map(files);
  copy.set(path, enc.encode(change(dec.decode(files.get(path)!))));
  return copy;
}

/** A copy of `files` with the records of one `_exact` kind changed. */
function editRecords(files: ReadonlyMap<string, Uint8Array>, kind: string, change: (record: Record<string, unknown>) => Record<string, unknown> | null): Map<string, Uint8Array> {
  const path = `_exact/${kind}-0001.jsonl`;
  return edit(files, path, (text) =>
    text
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => change(JSON.parse(l) as Record<string, unknown>))
      .filter((r) => r !== null)
      .map((r) => `${JSON.stringify(r)}\n`)
      .join(""),
  );
}

describe("positive", () => {
  it("reads the golden workspace back exactly: pages, bodies, databases, comments and files", async () => {
    const { workspace, files } = await exported();
    const read = await readWorkspaceExport(archiveOf(files));
    expect(read.notes).toEqual([]);
    // In the writer's order (by id), with links to what isn't exported made text.
    expect(read.pages).toEqual(byId(workspace.pages));
    for (const p of workspace.pages) expect(read.bodies.get(p.id) ?? null).toEqual(written(workspace, p.id));
    const pages = new Map(workspace.pages.map((p) => [p.id, p]));
    expect(byId(read.databases)).toEqual(byId(workspace.databases.map((d) => keepExported(d, pages))));
    expect(new Map(read.threads)).toEqual(new Map(workspace.threads));
    expect(read.files.map((f) => f.attachment)).toEqual(byId(workspace.attachments));
    expect(read.manifest.people).toEqual(workspace.people);
  });

  it("exports what it read to the same files, byte for byte", async () => {
    const { files } = await exported();
    const read = await readWorkspaceExport(archiveOf(files));
    const again = memorySink(asWorkspace(read, files).bytes);
    await writeWorkspace(memorySource(asWorkspace(read, files)), again);
    expect([...again.files.keys()].sort()).toEqual([...files.keys()].sort());
    for (const [path, bytes] of files) expect(dec.decode(again.files.get(path)!), path).toBe(dec.decode(bytes));
  });

  it("reads an archive unzipped under one folder, as most are", async () => {
    const { files } = await exported();
    const read = await readWorkspaceExport(archiveOf(files, "Golden/"));
    expect(read.notes).toEqual([]);
    expect(read.pages.length).toBe(87);
  });

  it("reads an edited page from its Markdown, keeping the ids of blocks that didn't change", async () => {
    const { files } = await exported();
    const changed = edit(files, "Plans/Q1.md", (t) => t.replace("Said once", "Said twice"));
    const read = await readWorkspaceExport(archiveOf(changed));
    const doc = read.bodies.get("pg_q1") as { content: Array<{ type: string; attrs: { id: string } }> };
    const quote = doc.content.find((b) => b.type === "quote")!;
    expect(quote.attrs.id).not.toBe("b_q");
    expect(JSON.stringify(quote)).toContain("Said twice");
    // Blocks around it keep theirs, and with them where comments are anchored.
    expect(doc.content.find((b) => b.type === "heading")!.attrs.id).toBe("b_h");
    expect(doc.content.some((b) => b.attrs?.id === "b_p1")).toBe(true);
    expect(read.notes).toEqual([expect.objectContaining({ code: "page-edited", id: "pg_q1", path: "Plans/Q1.md" })]);
    // A link to a database goes to its CSV, and comes back as a link to the database: nothing is lost.
    expect(JSON.stringify(doc)).toContain('"pageId":"db_tasks"');
    expect(read.notes[0]!.detail).not.toContain("losing");
  });

  it("takes relative links in an edited page back as pages, files and mentions", async () => {
    const { files } = await exported();
    const changed = edit(files, "Plans/Q1.md", (t) => `${t}\nSee [the plans](index.md) and [@Lin](fw-mention:user/u_lin).\n`);
    const read = await readWorkspaceExport(archiveOf(changed));
    const doc = JSON.stringify(read.bodies.get("pg_q1"));
    expect(doc).toContain('"kind":"page","targetId":"pg_plans"');
    expect(doc).toContain('"kind":"user","targetId":"u_lin"');
    expect(doc).toContain(`"attachmentId":"${aid("file")}"`);
    expect(doc).toContain('"type":"pageLink","attrs":{"id":"b_pl","pageId":"pg_plans"}');
  });

  it("recognises the manifest and the folder it is under", () => {
    expect(exportRoot([MANIFEST, "a.md"])).toBe("");
    expect(exportRoot(["Acme/workspace.yaml", "Acme/a.md"])).toBe("Acme/");
  });
});

describe("negative", () => {
  it("refuses an archive that isn't an export, or is of a version it doesn't know", async () => {
    const { files } = await exported();
    await expect(readWorkspaceExport(archiveOf(new Map([["notes.md", enc.encode("hi")]])))).rejects.toThrow(ExportFormatError);
    const newer = edit(files, MANIFEST, (t) => t.replace("version: 1", "version: 2"));
    await expect(readWorkspaceExport(archiveOf(newer))).rejects.toThrow(/newer than this app reads/);
    const other = edit(files, MANIFEST, (t) => t.replace("flat-workspace-export", "something-else"));
    await expect(readWorkspaceExport(archiveOf(other))).rejects.toThrow(/doesn't describe/);
    expect(() => readManifest("format: flat-workspace-export\nversion: 0\n")).toThrow(/no version/);
    expect(() => readManifest("[unclosed")).toThrow(/isn't valid YAML/);
  });

  it("refuses YAML aliases in the manifest, which can multiply a small file", () => {
    const text = "format: flat-workspace-export\nversion: 1\nworkspace: &w {id: w_1, name: W}\nexportedAt: 2026-12-21T00:00:00Z\nexportedBy: {id: u_1, name: U}\nother: *w\n";
    expect(() => readManifest(text)).toThrow(/isn't valid YAML/);
  });

  it("leaves out a body that isn't a document of our schema, and says so", async () => {
    const { files } = await exported();
    const bad = editRecords(files, "pages", (r) => ((r["page"] as { id: string }).id === "pg_index" ? { ...r, doc: { type: "doc", content: [{ type: "script", text: "alert(1)" }] } } : r));
    const read = await readWorkspaceExport(archiveOf(bad));
    expect(read.bodies.get("pg_index")).toBeNull();
    expect(read.notes).toEqual(expect.arrayContaining([expect.objectContaining({ code: "body-invalid", id: "pg_index" })]));
  });

  it("drops edges, rows, cells and formulas that name what isn't in the archive or isn't valid", async () => {
    const { files } = await exported();
    const bad = editRecords(files, "databases", (r) => {
      if (r["id"] !== "db_tasks") return r;
      const d = r as unknown as ExportDatabase;
      return {
        ...r,
        edges: [...d.edges, { id: "e_out", propertyId: pid("rel"), fromRow: "rw_1", toRow: "row_in_the_destination" }, { id: "e_wrong", propertyId: pid("rel"), fromRow: "rw_1", toRow: "rw_2" }],
        rows: [...d.rows.map((row) => (row.id === "rw_2" ? { ...row, cells: { ...row.cells, [pid("person")]: "u_someone_else", [pid("number")]: "five" } } : row)), { id: "rw_foreign", cells: {}, unconverted: {} }, { id: "pr_1", cells: {}, unconverted: {} }],
        formulas: [...d.formulas.filter((f) => f.propertyId !== pid("now")), { propertyId: pid("now"), languageVersion: 1, source: "[#p_notadatabasepropertyxx] +", disabled: false }],
      };
    });
    const read = await readWorkspaceExport(archiveOf(bad));
    const tasks = read.databases.find((d) => d.id === "db_tasks")!;
    expect(tasks.edges.map((e) => e.id)).toEqual(["e_1", "e_2", "e_3"]);
    expect(tasks.rows.map((r) => r.id)).toEqual(["rw_1", "rw_2", "rw_3"]);
    const rw2 = tasks.rows.find((r) => r.id === "rw_2")!;
    expect(rw2.cells[pid("person")]).toBeUndefined();
    expect(rw2.cells[pid("number")]).toBeUndefined();
    expect(rw2.cells[pid("check")]).toBe(false);
    expect(tasks.formulas.map((f) => f.propertyId)).not.toContain(pid("now"));
    const codes = read.notes.map((n) => n.code);
    for (const code of ["edge-invalid", "row-invalid", "cell-invalid", "formula-invalid"]) expect(codes).toContain(code);
  });

  it("hashes a file's bytes itself: what the archive claims about them means nothing", async () => {
    const { files } = await exported();
    const path = [...files.keys()].find((p) => p.endsWith("report (final).pdf"))!;
    const swapped = new Map(files);
    swapped.set(path, enc.encode("other bytes"));
    const read = await readWorkspaceExport(archiveOf(swapped));
    const file = read.files.find((f) => f.attachment.id === aid("file"))!;
    expect(file.attachment.size).toBe(11);
    expect(file.attachment.sha256).not.toBe((await goldenWorkspace()).attachments[1]!.sha256);
    expect(read.notes).toEqual([expect.objectContaining({ code: "file-changed", id: aid("file") })]);
  });

  it("notes an edited CSV or schema file, and reads the database from _exact", async () => {
    const { files } = await exported();
    const changed = edit(files, "Tasks/Tasks.csv", (t) => t.replace("Fix the login", "Fixed"));
    const read = await readWorkspaceExport(archiveOf(changed));
    expect(read.pages.find((p) => p.id === "rw_1")!.title).toBe("Fix the login");
    expect(read.notes).toEqual([expect.objectContaining({ code: "table-edited", id: "db_tasks", path: "Tasks/Tasks.csv" })]);
  });

  it("leaves out comments that aren't valid and threads with none left", async () => {
    const { files } = await exported();
    const bad = editRecords(files, "comments", (r) => ({
      ...r,
      threads: (r["threads"] as ExportThread[]).map((t) => (t.id === "th_3" ? { ...t, comments: [{ ...t.comments[0], body: { type: "doc", content: [{ type: "heading", content: [] }] } }] } : t)),
    }));
    const read = await readWorkspaceExport(archiveOf(bad));
    expect(read.threads.get("pg_q1")!.map((t) => t.id)).toEqual(["th_1", "th_2"]);
    expect(read.notes.map((n) => n.code)).toContain("comment-invalid");
  });

  it("refuses an export past its limits before reading pages' text", async () => {
    const { files } = await exported();
    await expect(readWorkspaceExport(archiveOf(files), { ...OURS_LIMITS, pages: 10 })).rejects.toThrow(/more than 10 pages/);
    await expect(readWorkspaceExport(archiveOf(files), { ...OURS_LIMITS, rows: 4 })).rejects.toThrow(/more than 4 rows/);
    await expect(readWorkspaceExport(archiveOf(files), { ...OURS_LIMITS, totalBytes: 100 })).rejects.toThrow(/larger than an import takes/);
  });
});

describe("edge cases", () => {
  it("brings a page whose Markdown file is gone back from _exact, and says so", async () => {
    const { files } = await exported();
    const gone = new Map(files);
    gone.delete("Plans/Q1.md");
    const read = await readWorkspaceExport(archiveOf(gone));
    expect(read.bodies.get("pg_q1")).toEqual(written(await goldenWorkspace(), "pg_q1"));
    expect(read.notes).toEqual([expect.objectContaining({ code: "page-file-missing", id: "pg_q1" })]);
  });

  it("skips lines that aren't JSON, and a page listed twice keeps its first", async () => {
    const { files } = await exported();
    const path = "_exact/pages-0001.jsonl";
    const text = dec.decode(files.get(path)!);
    const first = text.split("\n")[0]!;
    const broken = new Map(files);
    broken.set(path, enc.encode(`${text}not json\n${first.replace('"title":"Plans"', '"title":"Other"')}\n`));
    const read = await readWorkspaceExport(archiveOf(broken));
    expect(read.pages.find((p) => p.id === "pg_plans")!.title).toBe("Plans");
    expect(read.notes.map((n) => n.code).sort()).toEqual(["line-invalid", "page-duplicate"]);
  });

  it("puts a page whose parent is missing at the top, and leaves out a row whose database is", async () => {
    const { files } = await exported();
    const cut = editRecords(files, "pages", (r) => {
      const id = (r["page"] as { id: string }).id;
      return id === "pg_plans" || id === "db_projects" ? null : r;
    });
    const read = await readWorkspaceExport(archiveOf(cut));
    expect(read.pages.find((p) => p.id === "pg_q1")!.parentId).toBeNull();
    expect(read.pages.some((p) => p.id === "pr_1")).toBe(false);
    // The relation into the missing database goes, and the rollup over it with it.
    const tasks = read.databases.find((d) => d.id === "db_tasks")!;
    expect(tasks.properties.some((p) => p.property.id === pid("rel"))).toBe(false);
    expect(tasks.edges).toEqual([]);
    expect(read.notes.map((n) => n.code)).toEqual(expect.arrayContaining(["parent-missing", "row-orphan", "relation-target-missing", "database-invalid"]));
  });

  it("reads an empty workspace", async () => {
    const empty: Workspace = { ...(await goldenWorkspace()), pages: [], bodies: new Map(), databases: [], threads: new Map(), attachments: [], bytes: new Map() };
    const { files } = await exported(empty);
    const read = await readWorkspaceExport(archiveOf(files));
    expect(read.pages).toEqual([]);
    expect(read.notes).toEqual([]);
  });

  it("splits _exact into files of a set size and reads them in order", async () => {
    const workspace = await goldenWorkspace();
    const sink = memorySink(workspace.bytes);
    await writeWorkspace(memorySource(workspace), sink, { shardBytes: 2_000 });
    const shards = [...sink.files.keys()].filter((p) => p.startsWith("_exact/pages-"));
    expect(shards.length).toBeGreaterThan(3);
    const read = await readWorkspaceExport(archiveOf(sink.files));
    expect(read.pages).toEqual(byId(workspace.pages));
  });

  it("skips an _exact file larger than an export writes", async () => {
    const { files } = await exported();
    const read = await readWorkspaceExport(archiveOf(files), { ...OURS_LIMITS, shardBytes: 10 });
    expect(read.pages).toEqual([]);
    expect(read.notes.every((n) => n.code === "shard-too-large" || n.code === "page-file-missing" || n.code === "table-edited")).toBe(true);
  });
});
