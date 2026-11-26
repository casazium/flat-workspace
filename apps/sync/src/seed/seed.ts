import { jsonToYDoc } from "@workspace/editor";
import { issueToken } from "@workspace/tokens";
import type pg from "pg";
import * as Y from "yjs";
import { BROWSER_BACKOFF, PageSocket, type PageHandle } from "../client.ts";

/**
 * Demo pages for staging (M1 plan, step 6). Page rows go straight into Postgres; each body is written as an ordinary
 * client of this service, so the update gate checks the seeded content like anyone else's.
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

export type SeedOptions = { pool: pg.Pool; syncUrl: string; tokenSecret: string; workspaceId: string; pages?: SeedPage[]; timeoutMs?: number };

/** Seeds a workspace that has no pages yet, and returns the new page ids in the order they were written. */
export async function seedWorkspace({ pool, syncUrl, tokenSecret, workspaceId, pages = DEMO_PAGES, timeoutMs = 15_000 }: SeedOptions): Promise<string[]> {
  const workspace = await pool.query("SELECT 1 FROM app.workspace WHERE id = $1", [workspaceId]);
  if (workspace.rowCount === 0) throw new Error(`no workspace ${workspaceId}: create it first with the server's admin invite command`);
  const existing = await pool.query("SELECT 1 FROM app.page WHERE workspace_id = $1 LIMIT 1", [workspaceId]);
  if (existing.rowCount !== 0) throw new Error(`workspace ${workspaceId} already has pages; seeding only fills an empty workspace`);

  const rows: Array<{ id: string; page: SeedPage }> = [];
  const insert = async (list: SeedPage[], parentId: string | null) => {
    for (const [i, page] of list.entries()) {
      const pageId = `p_seed_${workspaceId}_${rows.length + 1}`;
      await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, icon, sort_key) VALUES ($1, $2, $3, $4, $5, $6)", [
        pageId,
        workspaceId,
        parentId,
        page.title,
        page.icon ?? null,
        `a${String(i).padStart(4, "0")}`,
      ]);
      rows.push({ id: pageId, page });
      await insert(page.children ?? [], pageId);
    }
  };
  await insert(pages, null);

  const socket = new PageSocket(syncUrl, BROWSER_BACKOFF);
  const token = async () => issueToken({ sub: "seed", ws: workspaceId, name: "Demo seed" }, { secret: tokenSecret, lifetimeS: 300 });
  try {
    for (const { id: pageId, page } of rows) {
      const handle = socket.open(pageId, token);
      try {
        await waitFor(handle, () => handle.status === "open", `page ${pageId} to open`, timeoutMs);
        // An empty page keeps the empty body the server made when it was opened.
        if (page.body.length === 0) continue;
        Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: page.body })));
        await waitFor(handle, () => handle.saved, `page ${pageId} to be saved`, timeoutMs);
      } finally {
        handle.close();
      }
    }
  } finally {
    socket.destroy();
  }
  return rows.map((row) => row.id);
}

/** Resolves when `done()` holds, re-checked on every change; rejects if the page stops or the time runs out. */
function waitFor(handle: PageHandle, done: () => boolean, what: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`timed out waiting for ${what}`)), timeoutMs);
    const check = () => {
      if (done()) finish(null);
      else if (["rejected", "revoked", "expired", "denied", "closed"].includes(handle.status)) finish(new Error(`${what}: the page was ${handle.status}${handle.reason ? ` (${handle.reason})` : ""}`));
    };
    const off = handle.onChange(check);
    function finish(error: Error | null) {
      clearTimeout(timer);
      off();
      if (error === null) resolve();
      else reject(error);
    }
    check();
  });
}
