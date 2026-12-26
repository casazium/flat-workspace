import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Records what an older version of the app sends (see README.md here). It drives that version's own write functions,
 * PowerSync queue and uploader through a day's work, on a device holding the workspace of
 * `packages/db/src/older-database.ts`, and writes every request, with the hash that version's server gave each change.
 *
 *   node apps/server/fixtures/older-apps/record.ts <checkout of the older version, installed> <name>
 */
const [checkout, name] = process.argv.slice(2);
if (checkout === undefined || name === undefined) throw new Error("usage: record.ts <checkout> <name>");
const load = (path: string): Promise<any> => import(pathToFileURL(join(checkout, path)).href).catch((e: NodeJS.ErrnoException) => (e.code === "ERR_MODULE_NOT_FOUND" && String(e.message).includes(path) ? null : Promise.reject(e)));

const { queueDb } = await load("apps/web/src/rows/queue-testing.ts");
const { uploader } = await load("apps/web/src/rows/upload.ts");
const { parseUpload } = await load("apps/server/src/upload/parse.ts");
const { TABLES } = await load("apps/web/src/rows/schema.ts");
const writes = await load("apps/web/src/rows/writes.ts");
const databases = await load("apps/web/src/rows/databases.ts");
const comments = await load("apps/web/src/rows/comments.ts");
const notifications = await load("apps/web/src/rows/notifications.ts");
const favorites = await load("apps/web/src/rows/favorites.ts");

/** When every change was made. The replay takes the server's clock to be a little later. */
const AT = Date.UTC(2026, 11, 7, 12);
const W = "w_studio";
type Recorded = { by: string; headers: Record<string, string>; body: { installId: string; ops: Array<Record<string, unknown>> }; hashes: string[] };
const requests: Recorded[] = [];

/** One person's device: rows as synced, then the app's writes, each sent as it's made. */
async function device(by: string, rows: Array<[string, Record<string, unknown>]>, work: (db: any, opts: any, send: () => Promise<void>) => Promise<void>): Promise<void> {
  const { db, drain, close } = await queueDb();
  for (const [table, row] of rows) {
    if (!(table in TABLES)) continue;
    const known = Object.entries(row).filter(([c]) => c === "id" || c in TABLES[table]);
    await db.execute(`INSERT INTO ${table} (${known.map(([c]) => c).join(", ")}) VALUES (${known.map(() => "?").join(", ")})`, known.map(([, v]) => v));
  }
  await drain();
  let n = 0;
  const id = (prefix: string) => `${prefix}_${by.slice(2)}_${String(++n).padStart(4, "0")}`;
  const upload = uploader({
    origin: "",
    installId: `d_${by.slice(2)}_${name}`,
    userId: by,
    signedIn: async () => true,
    onSignedOut: () => {},
    record: async (refused: unknown[]) => {
      throw new Error(`refused: ${JSON.stringify(refused)}`);
    },
    fetcher: async (_url: string, init: { headers: Record<string, string>; body: string }) => {
      const body = JSON.parse(init.body);
      requests.push({ by, headers: init.headers, body, hashes: parseUpload(body).ops.map((o: { hash: string }) => o.hash) });
      return new Response(JSON.stringify({ results: body.ops.map((o: { metadata: string }) => ({ opId: JSON.parse(o.metadata).opId, status: "applied" })) }), { status: 200 });
    },
  });
  const send = async () => {
    for (;;) {
      const before = requests.length;
      await upload(db);
      if (requests.length === before) return;
    }
  };
  await work(db, { userId: by, now: () => AT, newId: id, newPropertyId: () => id("p").padEnd(24, "x"), newToken: () => "a".repeat(43) }, send);
  await send();
  await close();
}

const page = (id: string, extra: Record<string, unknown> = {}): [string, Record<string, unknown>] => ["page", { id, workspace_id: W, parent_id: null, scope: "workspace", kind: "page", title: id, sort_key: "a", ...extra }];
/** The Tasks database's one property: `STATUS` in packages/db/src/older-database.ts. */
const STATUS = "p_status".padEnd(24, "0");
const status = { id: STATUS, databaseId: "d_tasks", name: "Status", version: 1, deletedAt: null, type: "select", options: [{ id: "o_todo", name: "To do" }] };
const table = { id: "v_tasks", databaseId: "d_tasks", name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] };
const held: Array<[string, Record<string, unknown>]> = [
  ["workspace", { id: W, name: "Studio", links_enabled: 1 }],
  ...(["owner", "member", "member", "guest"] as const).map((role, i): [string, Record<string, unknown>] => ["workspace_member", { id: `${["u_olu", "u_mel", "u_ann", "u_gus"][i]}:${W}`, workspace_id: W, user_id: ["u_olu", "u_mel", "u_ann", "u_gus"][i], role }]),
  page("p_plan", { title: "Plan" }),
  page("p_notes", { title: "Notes", parent_id: "p_plan" }),
  page("p_shared", { title: "Shared", sort_key: "b" }),
  page("d_tasks", { title: "Tasks", kind: "database", sort_key: "c" }),
  page("r_first", { title: "First", kind: "row", parent_id: "d_tasks" }),
  ["page_share", { id: "u_gus:p_shared", page_id: "p_shared", user_id: "u_gus", level: "edit" }],
  ["database_property", { id: STATUS, database_id: "d_tasks", workspace_id: W, position: "a", property: JSON.stringify(status) }],
  ["database_view", { id: "v_tasks", database_id: "d_tasks", workspace_id: W, position: "a", view: JSON.stringify(table) }],
  ["row_values", { id: "r_first", database_id: "d_tasks", workspace_id: W, cells: JSON.stringify({ [STATUS]: "o_todo" }), unconverted: "{}" }],
  ["comment_thread", { id: "t_first", page_id: "p_plan", workspace_id: W, block_id: "b_1", quote: "Launch", created_by: "u_mel", created_at: "2026-12-06T09:00:00.000Z" }],
  ["comment", { id: "c_first", thread_id: "t_first", page_id: "p_plan", workspace_id: W, author_id: "u_mel", body: JSON.stringify(said("When?")), created_at: "2026-12-06T09:00:00.000Z" }],
  ["notification", { id: "n_first", workspace_id: W, page_id: "p_plan", kind: "new_thread", thread_id: "t_first", block_id: "b_1", actor_id: "u_mel", excerpt: "When?", created_at: "2026-12-06T09:00:00.000Z" }],
];
function said(text: string) {
  return { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] };
}

await device("u_olu", held, async (db, opts, send) => {
  const pages = writes.pageWrites(db, opts);
  const trip = await pages.create(W, null);
  await send();
  await pages.rename(trip, "Trip 🏔 — “plans”");
  const child = await pages.create(W, trip);
  await pages.rename(child, "Packing");
  await pages.move(child, null);
  await pages.trash("p_notes");
  await pages.restore("p_notes");
  const diary = await pages.create(W, null, "private");
  await pages.rename(diary, "Diary");
  const shares = writes.shareWrites(db, opts);
  await shares.set(trip, "u_gus", "view");
  await shares.set(trip, "u_gus", "edit");
  const links = writes.linkWrites(db, { ...opts, newToken: undefined, hash: async () => "ab".repeat(32) });
  const link = await links.make("p_plan", W, "u_olu");
  await links.revoke(link.id);
  await writes.workspaceWrites(db, opts).setLinks(W, false);
  const members = writes.memberWrites(db, opts);
  await members.setRole(`u_mel:${W}`, "admin");
  await members.remove(`u_ann:${W}`);
  if (databases !== null) {
    const d = databases.databaseWrites(db, opts);
    const crm = await d.create(W, null);
    const company = await d.addRow(crm);
    const props: Record<string, string> = {};
    for (const type of databases.PICKABLE_TYPES) props[type] = await d.addProperty(crm, `A ${type}`, type);
    await d.setCells(company, { [props["text"]!]: "Ærø 李", [props["number"]!]: 12.5, [props["checkbox"]!]: true, [props["person"]!]: "u_mel" });
    await d.setCells(company, { [props["number"]!]: null });
    const relation = await d.addRelation(crm, "Tasks", "d_tasks", { name: "Company" });
    await d.link(company, relation, "r_first");
    await d.addRollup(crm, "How many", { relationPropertyId: relation, targetPropertyId: STATUS, aggregate: "count" });
    const formula = await d.addFormula(crm, "Double");
    await d.setFormula(formula, "1 + 1", 1, 0);
    await d.setFormula(formula, "2 + 2", 1, 0);
    const view = await d.addView("d_tasks", { name: "Board", type: "board", filters: [], sorts: [], groupByPropertyId: STATUS, hiddenPropertyIds: [] });
    const spare = await d.addView("d_tasks", { name: "Spare", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] });
    await d.deleteView(spare);
    const kanban = { name: "Kanban", type: "board", groupByPropertyId: STATUS };
    // Before decision 0161, a view was written whole.
    if (d.editView === undefined) await d.setView({ ...table, id: view, ...kanban });
    else await d.editView(view, (v: object) => ({ ...v, ...kanban }));
    await d.moveRows([{ id: "r_first", sortKey: "m" }], { rowId: "r_first", cells: { [STATUS]: null } });
  }
  if (comments !== null) {
    const c = comments.commentWrites(db, opts);
    const thread = await c.start("p_shared", W, { blockId: "b_9", start: null, end: null, quote: "Budget" }, said("Is this final?"), "u_olu");
    const reply = await c.reply("t_first", said("On Friday"), "u_olu");
    await c.edit(reply, said("On Monday"));
    await c.resolve(thread, true);
    await c.resolve(thread, false);
    await c.remove(await c.reply("t_first", said("Oops"), "u_olu"));
  }
  if (notifications !== null) {
    const n = notifications.notificationWrites(db, opts);
    await n.mark(["n_first"], true);
    if (n.setElsewhere !== undefined) {
      await n.setElsewhere("u_olu", W, "email", false);
      await n.setElsewhere("u_olu", W, "slack", false);
    }
  }
  if (favorites !== null) {
    const f = favorites.favoriteWrites(db, opts);
    for (const id of ["p_plan", "p_shared", trip]) await f.add("u_olu", W, id);
    await f.move("u_olu", W, trip, -1);
    await f.remove("u_olu", "p_plan");
  }
});

await device("u_gus", [["guest_page", { id: "u_gus:p_shared", user_id: "u_gus", page_id: "p_shared", workspace_id: W, level: "edit", kind: "page", title: "Shared", parent_id: null, sort_key: "b" }]], async (db, opts) => {
  const pages = writes.pageWrites(db, opts);
  await pages.rename("p_shared", "Shared by Gus");
  const under = await pages.create(W, "p_shared");
  await pages.rename(under, "Under it");
});

const out = join(import.meta.dirname, `${name}.json`);
writeFileSync(out, `${JSON.stringify({ at: AT, requests }, null, 1)}\n`);
console.log(name, "requests", requests.length, "changes", requests.reduce((n, r) => n + r.body.ops.length, 0), "tables", [...new Set(requests.flatMap((r) => r.body.ops.map((o) => o["table"])))].join(" "));
