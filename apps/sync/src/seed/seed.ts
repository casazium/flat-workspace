import { jsonToYDoc } from "@workspace/editor";
import type pg from "pg";
import * as Y from "yjs";
import { fullCheck } from "../gate.ts";

/**
 * Demo pages for staging (M1 plan, step 6). Page rows and bodies go straight into Postgres, in one transaction. Each
 * body passes the update gate's whole-document check first, so seeded content meets the rules anyone's edits must.
 * (Until M2 PR 6a the bodies went through the sync service; a seed has no membership, so it now writes them itself.)
 */
type Inline = { type: "text"; text: string; marks?: Array<{ type: string }> };
type Block = { type: string; attrs?: Record<string, unknown>; content?: Array<Block | Inline> };
export type SeedPage = { title: string; icon?: string; body: Block[]; children?: SeedPage[] };

let n = 0;
const id = () => ({ id: `b_seed_${++n}` });
const text = (value: string, ...marks: string[]): Inline => (marks.length === 0 ? { type: "text", text: value } : { type: "text", text: value, marks: marks.map((type) => ({ type })) });
const p = (...content: Inline[]): Block => ({ type: "paragraph", attrs: id(), ...(content.length === 0 ? {} : { content }) });
const h = (level: 1 | 2 | 3, value: string): Block => ({ type: "heading", attrs: { ...id(), level }, content: [text(value)] });
const ul = (...items: string[]): Block => ({ type: "bulletList", attrs: id(), content: items.map((item) => ({ type: "listItem", attrs: id(), content: [p(text(item))] })) });
const ol = (...items: string[]): Block => ({ type: "orderedList", attrs: { ...id(), start: 1 }, content: items.map((item) => ({ type: "listItem", attrs: id(), content: [p(text(item))] })) });
const todo = (value: string, checked = false): Block => ({ type: "todo", attrs: { ...id(), checked }, content: [p(text(value))] });
const quote = (value: string): Block => ({ type: "quote", attrs: id(), content: [p(text(value))] });
const code = (language: string, value: string): Block => ({ type: "code", attrs: { ...id(), language }, content: [text(value)] });
const hr = (): Block => ({ type: "divider", attrs: id() });

export const DEMO_PAGES: SeedPage[] = [
  {
    title: "Welcome",
    icon: "👋",
    body: [
      h(1, "Welcome to the workspace"),
      p(text("This is a staging copy for trying the editor. Everything you type is saved for everyone in this workspace.")),
      h(2, "Try these"),
      todo("Start a line with # for a heading, - for a list, [] for a to-do, > for a quote"),
      todo("Type --- on an empty line for a divider"),
      todo("Open this page in a second window and type in both", false),
      todo("Read this page", true),
      hr(),
      quote("Pages, not seats: one flat price for the whole team."),
    ],
  },
  {
    title: "Team roadmap",
    icon: "🗺️",
    body: [h(1, "Roadmap"), p(text("What we're working on, in order.")), ol("Editor and page sync", "Databases and views", "Import from open formats")],
    children: [
      {
        title: "Q1 goals",
        body: [h(2, "Q1 goals"), ul("Ship the editor to partners", "Measure page load on real hardware", "Collect feedback weekly"), code("ts", "const ready = goals.every((goal) => goal.done);")],
      },
    ],
  },
  { title: "Meeting notes", icon: "📝", body: [h(2, "Weekly sync"), p(text("Decisions", "bold"), text(": none yet.")), p()] },
];

export type SeedOptions = { pool: pg.Pool; workspaceId: string; pages?: SeedPage[] };

/** A page's body as the server stores it, checked as the gate checks a whole document; throws if it breaks a rule. */
export function seedBody(body: Block[]): Uint8Array {
  const doc = jsonToYDoc({ type: "doc", content: body });
  try {
    fullCheck(doc);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

/** Seeds a workspace that has no pages yet, and returns the new page ids in the order they were written. */
export async function seedWorkspace({ pool, workspaceId, pages = DEMO_PAGES }: SeedOptions): Promise<string[]> {
  const workspace = await pool.query("SELECT 1 FROM app.workspace WHERE id = $1", [workspaceId]);
  if (workspace.rowCount === 0) throw new Error(`no workspace ${workspaceId}: create it first with the server's admin invite command`);
  // Every body is built and checked before anything is written.
  const rows: Array<{ id: string; parentId: string | null; page: SeedPage; sortKey: string; body: Uint8Array | null }> = [];
  const plan = (list: SeedPage[], parentId: string | null) => {
    for (const [i, page] of list.entries()) {
      const id = `p_seed_${workspaceId}_${rows.length + 1}`;
      // An empty page gets the empty body the server makes when it is first opened.
      rows.push({ id, parentId, page, sortKey: `a${String(i).padStart(4, "0")}`, body: page.body.length === 0 ? null : seedBody(page.body) });
      plan(page.children ?? [], id);
    }
  };
  plan(pages, null);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query("SELECT 1 FROM app.page WHERE workspace_id = $1 LIMIT 1", [workspaceId]);
    if (existing.rowCount !== 0) throw new Error(`workspace ${workspaceId} already has pages; seeding only fills an empty workspace`);
    for (const row of rows) {
      await client.query("INSERT INTO app.page (id, workspace_id, parent_id, title, icon, sort_key) VALUES ($1, $2, $3, $4, $5, $6)", [
        row.id,
        workspaceId,
        row.parentId,
        row.page.title,
        row.page.icon ?? null,
        row.sortKey,
      ]);
      if (row.body !== null) await client.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [row.id, row.body]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return rows.map((row) => row.id);
}
