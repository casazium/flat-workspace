import { titlePropertyId } from "@workspace/schema/title";
import type { ExportAttachment, ExportDatabase, ExportPage, ExportPerson, ExportThread } from "./format.ts";
import { foldName } from "./names.ts";
import type { ExportSink, ExportSource } from "./write.ts";

/**
 * The golden workspace (docs/design/workspace-export.md, "Fidelity"), written in-house: every block type and mark,
 * every property type, relations both ways, formulas and rollups across databases, both view kinds, comments,
 * attachments, a Private page, a tree deeper than the importer's path limits, and titles that collide, hold Unicode or
 * YAML syntax, or are named `index` or `CON`. Tests export it, read it back and export again; nothing may change.
 *
 * Also an in-memory source and sink, and an archive over what a sink holds, so tests need no server or disk.
 */

/** An id of the shape a property id must have. */
/**
 * How much longer work takes on four times the input: about 4 when it's linear, about 16 when it's quadratic.
 * Measured in this process's CPU time, which other work on a busy machine doesn't add to (each test file runs in a
 * process of its own), with the two sizes alternated and the fastest of five runs of each kept.
 */
export function growth(work: (n: number) => void, n: number): number {
  const cpu = (size: number) => {
    const started = process.cpuUsage();
    work(size);
    const used = process.cpuUsage(started);
    return used.user + used.system;
  };
  cpu(n); // warm up the compiler first
  let small = Infinity;
  let large = Infinity;
  for (let i = 0; i < 5; i += 1) {
    small = Math.min(small, cpu(n));
    large = Math.min(large, cpu(4 * n));
  }
  return large / Math.max(small, 1);
}

export const pid = (name: string): string => `p_${name.replace(/[^A-Za-z0-9_-]/g, "-").padEnd(22, "0")}`;
export const aid = (name: string): string => `a_${name.replace(/[^A-Za-z0-9_-]/g, "-").padEnd(16, "0")}`;

export type Workspace = {
  readonly workspace: { readonly id: string; readonly name: string };
  readonly exportedAt: string;
  readonly exporter: ExportPerson;
  readonly people: readonly ExportPerson[];
  readonly pages: readonly ExportPage[];
  readonly bodies: ReadonlyMap<string, unknown>;
  readonly databases: readonly ExportDatabase[];
  readonly threads: ReadonlyMap<string, readonly ExportThread[]>;
  readonly attachments: readonly ExportAttachment[];
  readonly bytes: ReadonlyMap<string, Uint8Array>;
};

const T = "2026-12-01T10:00:00.000Z";
const page = (id: string, title: string, parentId: string | null, sortKey: string, extra: Partial<ExportPage> = {}): ExportPage => ({
  id,
  parentId,
  kind: "page",
  title,
  icon: null,
  sortKey,
  private: false,
  createdAt: T,
  updatedAt: T,
  ...extra,
});
const p = (id: string, ...content: unknown[]) => ({ type: "paragraph", attrs: { id }, content });
const t = (text: string, ...marks: string[]) => ({ type: "text", text, ...(marks.length === 0 ? {} : { marks: marks.map((m) => (m.startsWith("http") ? { type: "link", attrs: { href: m } } : { type: m })) }) });

const bytesOf = (text: string) => new TextEncoder().encode(text);
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
async function digest(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)));
}

export async function goldenWorkspace(): Promise<Workspace> {
  const people: ExportPerson[] = [
    { id: "u_ada", name: "Ada Lovelace" },
    { id: "u_lin", name: "Lin" },
  ];
  // A PNG signature, so its kind is read from its bytes as an upload's is; the rest needn't be a picture.
  const img = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...bytesOf("not really a picture")]);
  const doc = bytesOf("%PDF-1.4 a small file");
  const attachments: ExportAttachment[] = [
    { id: aid("image"), pageId: "pg_q1", name: "diagram.png", mediaType: "image/png", size: img.length, sha256: await digest(img) },
    { id: aid("file"), pageId: "pg_q1", name: "report (final).pdf", mediaType: "application/octet-stream", size: doc.length, sha256: await digest(doc) },
    // The same bytes under another name, on another page: one copy in _files per name.
    { id: aid("again"), pageId: "pg_plans", name: "diagram.png", mediaType: "image/png", size: img.length, sha256: await digest(img) },
  ];
  const bytes = new Map([
    [aid("image"), img],
    [aid("file"), doc],
    [aid("again"), img],
  ]);

  const pages: ExportPage[] = [
    page("pg_plans", "Plans", null, "a0", { icon: "📋" }),
    page("pg_q1", "Q1", "pg_plans", "a0"),
    page("pg_index", "index", "pg_plans", "a1"),
    page("pg_con", "CON", "pg_plans", "a2"),
    page("pg_notes1", "Notes", null, "a1"),
    page("pg_notes2", "notes", null, "a2"),
    page("pg_yaml", "a: b # c\n--- [x]", null, "a3"),
    page("pg_empty", "", null, "a4"),
    page("pg_uni", "Réunion 🚀 دفتر", null, "a5"),
    page("pg_mine", "Mine", null, "a6", { private: true }),
    page("db_tasks", "Tasks", null, "a7", { kind: "database", icon: "✅" }),
    page("db_projects", "Projects", null, "a8", { kind: "database" }),
    page("rw_1", "Fix the login", "db_tasks", "a0", { kind: "row" }),
    page("rw_2", "Write docs", "db_tasks", "a1", { kind: "row" }),
    page("rw_3", "", "db_tasks", "a2", { kind: "row" }),
    page("pr_1", "Launch", "db_projects", "a0", { kind: "row" }),
    page("pr_2", "Beta", "db_projects", "a1", { kind: "row" }),
  ];
  // A branch deeper than the importer's 64 path segments.
  let parent = "pg_plans";
  for (let i = 0; i < 70; i += 1) {
    const id = `pg_deep${i}`;
    pages.push(page(id, `Level ${i} of a long way down`, parent, "b0"));
    parent = id;
  }

  const bodies = new Map<string, unknown>();
  bodies.set("pg_q1", {
    type: "doc",
    content: [
      { type: "heading", attrs: { id: "b_h", level: 2 }, content: [t("Every block")] },
      p("b_p1", t("Bold", "bold"), t(" and "), t("italic", "italic"), t(", "), t("under", "underline"), t(", "), t("gone", "strike"), t(", "), t("code", "inlineCode"), t(" and a "), t("link", "https://example.com/a(b)")),
      p("b_p2", t("Ask "), { type: "mention", attrs: { kind: "user", targetId: "u_ada" } }, t(" about "), { type: "mention", attrs: { kind: "page", targetId: "pg_plans" } }, t(" by "), { type: "mention", attrs: { kind: "date", targetId: "2026-12-24" } }, { type: "hardBreak" }, t("then stop.")),
      { type: "bulletList", attrs: { id: "b_ul" }, content: [{ type: "listItem", attrs: { id: "b_li1" }, content: [p("b_li1p", t("one")), { type: "bulletList", attrs: { id: "b_ul2" }, content: [{ type: "listItem", attrs: { id: "b_li2" }, content: [p("b_li2p", t("nested"))] }] }] }] },
      { type: "orderedList", attrs: { id: "b_ol", start: 3 }, content: [{ type: "listItem", attrs: { id: "b_li3" }, content: [p("b_li3p", t("third"))] }] },
      { type: "todo", attrs: { id: "b_todo", checked: true }, content: [p("b_todop", t("done"))] },
      { type: "toggle", attrs: { id: "b_tog" }, content: [p("b_togp", t("Open me")), p("b_togq", t("Hidden"))] },
      { type: "quote", attrs: { id: "b_q" }, content: [p("b_qp", t("Said once"))] },
      { type: "code", attrs: { id: "b_code", language: "ts" }, content: [t("const a = `x`;\n```\n")] },
      { type: "callout", attrs: { id: "b_call", icon: "🔥" }, content: [p("b_callp", t("Hot"))] },
      { type: "divider", attrs: { id: "b_div" } },
      { type: "image", attrs: { id: "b_img", attachmentId: aid("image"), url: null, alt: "A diagram", width: 320 } },
      { type: "image", attrs: { id: "b_hidden", attachmentId: aid("hidden"), url: null, alt: "Someone else's", width: null } },
      { type: "file", attrs: { id: "b_file", attachmentId: aid("file"), name: "report (final).pdf", size: doc.length } },
      {
        type: "table",
        attrs: { id: "b_tab" },
        content: [
          { type: "tableRow", content: [{ type: "tableCell", attrs: { header: true, align: null }, content: [p("b_c1", t("A | B"))] }, { type: "tableCell", attrs: { header: true, align: "right" }, content: [p("b_c2", t("2"))] }] },
          { type: "tableRow", content: [{ type: "tableCell", attrs: { header: false, align: null }, content: [p("b_c3", t("x"))] }, { type: "tableCell", attrs: { header: false, align: "right" }, content: [p("b_c4", t("y"))] }] },
        ],
      },
      { type: "pageLink", attrs: { id: "b_pl", pageId: "pg_plans" } },
      { type: "pageLink", attrs: { id: "b_pldb", pageId: "db_tasks" } },
      { type: "pageLink", attrs: { id: "b_plout", pageId: "pg_someone_elses" } },
      { type: "linkCard", attrs: { id: "b_card", url: "https://example.com/", title: "Example" } },
      p("b_last", t("x = 1 and x = 1 again")),
    ],
  });
  bodies.set("pg_plans", { type: "doc", content: [p("b_plans", t("The plans. See "), { type: "mention", attrs: { kind: "page", targetId: "pg_q1" } }), { type: "image", attrs: { id: "b_again", attachmentId: aid("again"), url: null, alt: "", width: null } }] });
  bodies.set("pg_index", { type: "doc", content: [p("b_ix", t("Not the folder's own page."))] });
  bodies.set("pg_yaml", { type: "doc", content: [p("b_y", t("---\nnot front matter"))] });
  bodies.set("pg_mine", { type: "doc", content: [p("b_m", t("Only mine."))] });
  bodies.set("rw_1", { type: "doc", content: [p("b_r1", t("Steps to reproduce."))] });
  bodies.set("pg_deep69", { type: "doc", content: [p("b_deep", t("Bottom."))] });

  const title = titlePropertyId("db_tasks");
  const tasks: ExportDatabase = {
    id: "db_tasks",
    properties: [
      { position: "a0", property: { id: pid("text"), name: "Notes", version: 0, deletedAt: null, type: "text" } },
      { position: "a1", property: { id: pid("number"), name: "Done", version: 1, deletedAt: null, type: "number", format: "percent" } },
      { position: "a2", property: { id: pid("select"), name: "Status", version: 0, deletedAt: null, type: "select", options: [{ id: "o_todo", name: "To do", color: "gray" }, { id: "o_done", name: "Done" }] } },
      { position: "a3", property: { id: pid("multi"), name: "Tags", version: 0, deletedAt: null, type: "multiSelect", options: [{ id: "o_a", name: "a, b" }, { id: "o_c", name: "c" }] } },
      { position: "a4", property: { id: pid("date"), name: "Due", version: 0, deletedAt: null, type: "date" } },
      { position: "a5", property: { id: pid("check"), name: "Urgent", version: 0, deletedAt: null, type: "checkbox" } },
      { position: "a6", property: { id: pid("person"), name: "Owner", version: 0, deletedAt: null, type: "person" } },
      { position: "a7", property: { id: pid("url"), name: "Link", version: 0, deletedAt: null, type: "url" } },
      { position: "a8", property: { id: pid("rel"), name: "Project", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "db_projects", backlinkPropertyId: pid("back") } },
      { position: "a9", property: { id: pid("formula"), name: "Score", version: 0, deletedAt: null, type: "formula" } },
      { position: "b0", property: { id: pid("now"), name: "Checked", version: 0, deletedAt: null, type: "formula" } },
      { position: "b1", property: { id: pid("old"), name: "Old", version: 2, deletedAt: "2026-11-30T00:00:00.000Z", type: "number", format: "plain" } },
      { position: "b2", property: { id: pid("usesold"), name: "Uses old", version: 0, deletedAt: null, type: "formula" } },
    ],
    formulas: [
      { propertyId: pid("formula"), languageVersion: 1, source: `IF([#${pid("check")}]; [#${pid("number")}] * 2; LEN([#${title}]))`, disabled: false },
      { propertyId: pid("now"), languageVersion: 1, source: "YEAR(TODAY())", disabled: false },
      { propertyId: pid("usesold"), languageVersion: 1, source: `[#${pid("old")}] + 1`, disabled: true },
    ],
    views: [
      { position: "a0", view: { id: "v_table", databaseId: "db_tasks", name: "All", type: "table", filters: [{ propertyId: pid("person"), operator: "equals", value: "u_ada" }], sorts: [{ propertyId: "title", direction: "asc" }], hiddenPropertyIds: [pid("url")], columnWidths: { title: 340, [pid("text")]: 420, [pid("rel")]: 90 }, columnTotals: { title: "rows", [pid("number")]: "sum", [pid("rel")]: "filled" } } },
      { position: "a1", view: { id: "v_board", databaseId: "db_tasks", name: "Board", type: "board", filters: [], sorts: [], groupByPropertyId: pid("select"), hiddenPropertyIds: [] } },
    ],
    rows: [
      { id: "rw_1", cells: { [pid("text")]: "=SUM(A1)", [pid("number")]: -5, [pid("select")]: "o_todo", [pid("multi")]: ["o_a", "o_c"], [pid("date")]: "2026-12-24", [pid("check")]: true, [pid("person")]: "u_ada", [pid("url")]: "https://example.com/x", [pid("old")]: 7 }, unconverted: {} },
      { id: "rw_2", cells: { [pid("text")]: "line one\nline \"two\", with a comma", [pid("number")]: 0.25, [pid("check")]: false }, unconverted: { [pid("select")]: { property: { id: pid("select"), name: "Status", version: 0, deletedAt: null, type: "text" }, value: "Someday" } } },
      { id: "rw_3", cells: {}, unconverted: {} },
    ],
    edges: [
      { id: "e_1", propertyId: pid("rel"), fromRow: "rw_1", toRow: "pr_1" },
      { id: "e_2", propertyId: pid("rel"), fromRow: "rw_2", toRow: "pr_1" },
      { id: "e_3", propertyId: pid("rel"), fromRow: "rw_2", toRow: "pr_2" },
    ],
  };
  const projects: ExportDatabase = {
    id: "db_projects",
    properties: [
      { position: "a0", property: { id: pid("back"), name: "Tasks", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "db_tasks", backlinkPropertyId: pid("rel") } },
      { position: "a1", property: { id: pid("count"), name: "Task count", version: 0, deletedAt: null, type: "rollup", relationPropertyId: pid("back"), targetPropertyId: title, aggregate: "count" } },
    ],
    formulas: [],
    views: [{ position: "a0", view: { id: "v_projects", databaseId: "db_projects", name: "Projects", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] } }],
    rows: [
      { id: "pr_1", cells: {}, unconverted: {} },
      { id: "pr_2", cells: {}, unconverted: {} },
    ],
    edges: [],
  };

  const comment = (id: string, text: string, authorId: string | null, authorName: string) => ({ id, authorId, authorName, createdAt: T, editedAt: null, body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] } });
  const threads = new Map<string, ExportThread[]>([
    [
      "pg_q1",
      [
        { id: "th_1", blockId: "b_p1", start: 0, end: 4, quote: "Bold", createdAt: T, resolvedAt: "2026-12-02T00:00:00.000Z", comments: [comment("cm_1", "Why bold?", "u_ada", "Ada Lovelace"), comment("cm_2", "Because.", null, "A former member")] },
        // The quote appears twice in its block: the offsets say which.
        { id: "th_2", blockId: "b_last", start: 15, end: 20, quote: "x = 1", createdAt: T, resolvedAt: null, comments: [comment("cm_3", "The second one.", "u_lin", "Lin")] },
        { id: "th_3", blockId: null, start: null, end: null, quote: "", createdAt: T, resolvedAt: null, comments: [comment("cm_4", "On the whole page.", "u_lin", "Lin")] },
      ],
    ],
  ]);

  return { workspace: { id: "w_golden", name: "Golden" }, exportedAt: "2026-12-21T12:00:00.000Z", exporter: people[0]!, people, pages, bodies, databases: [tasks, projects], threads, attachments, bytes };
}

/** A source over a workspace in memory. */
export function memorySource(w: Workspace): ExportSource {
  return {
    workspace: w.workspace,
    exportedAt: w.exportedAt,
    exporter: w.exporter,
    people: w.people,
    pages: w.pages,
    attachments: w.attachments,
    leftOut: ["secrets and access", "sharing", "personal and derived data", "history", "the trash"],
    filesLeftOut: [],
    body: async (id) => w.bodies.get(id) ?? null,
    database: async (id) => {
      const found = w.databases.find((d) => d.id === id);
      if (found === undefined) throw new Error(`no database ${id}`);
      return found;
    },
    threads: async (id) => w.threads.get(id) ?? [],
  };
}

export type MemorySink = ExportSink & { readonly files: Map<string, Uint8Array> };

/** A sink that keeps every file, attachments read from `bytes`. */
export function memorySink(bytes: ReadonlyMap<string, Uint8Array>): MemorySink {
  const files = new Map<string, Uint8Array>();
  // As a ZIP unzipped on a case-insensitive file system would see them: no path twice, and no file where a folder is.
  const folded = new Set<string>();
  const folders = new Set<string>();
  const claim = (path: string) => {
    const key = foldName(path);
    if (folded.has(key)) throw new Error(`written twice: ${path}`);
    if (folders.has(key)) throw new Error(`a file where a folder is: ${path}`);
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join("/");
      if (folded.has(dir)) throw new Error(`a folder where a file is: ${dir}`);
      folders.add(dir);
    }
    folded.add(key);
  };
  return {
    files,
    text: async (path, text) => {
      claim(path);
      files.set(path, new TextEncoder().encode(text));
    },
    file: async (path, attachment) => {
      claim(path);
      const found = bytes.get(attachment.id);
      if (found === undefined) throw new Error(`no bytes for ${attachment.id}`);
      files.set(path, found);
    },
  };
}

/** What a sink holds, as the reader's archive, under `root` (as an unzipped folder would be). */
export function archiveOf(files: ReadonlyMap<string, Uint8Array>, root = "") {
  const map = new Map([...files].map(([k, v]) => [root + k, v]));
  return {
    paths: [...map.keys()],
    size: (path: string) => map.get(path)?.length ?? 0,
    read: async (path: string) => {
      const found = map.get(path);
      if (found === undefined) throw new Error(`no file ${path}`);
      return found;
    },
  };
}
