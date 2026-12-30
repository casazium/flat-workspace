import { testDatabase } from "@workspace/db/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyUpload, type Applied, type Result } from "./apply.ts";
import { parseUpload } from "./parse.ts";
import { loadPart, MAX_LEVELS, type Part } from "./store.ts";

/**
 * An upload decided from the pages it needs gives what one decided from every page does (decision 0187). Two databases
 * hold the same; each upload goes to both, to one with only its part read and to the other with everything, and every
 * answer, every stored row and every notice to the page service must be the same.
 *
 * What makes the comparison mean something is `read`: an upload that needed more than it named reads everything in the
 * end, and would agree whatever was wrong. So each upload must have been decided the way it should.
 */

/** What the planner is made to do: as it does, always read everything, or leave out a page, as a mistake in it would. */
const plan = vi.hoisted(() => ({ all: false, hidden: null as string | null, uncounted: false, shallow: false, unrelated: false, broken: null as Error | null }));
vi.mock("./part.ts", async (original) => {
  const { partOf } = await original<typeof import("./part.ts")>();
  return {
    partOf: (...args: Parameters<typeof partOf>): Part | null => {
      const part = plan.all ? null : partOf(...args);
      if (part === null) return null;
      if (plan.broken !== null) {
        const error = plan.broken;
        return { ...part, get pages(): never { throw error; } };
      }
      const rows = new Map([...part.rows].map(([table, ids]) => [table, ids.filter((id) => id !== plan.hidden)] as const));
      return { pages: part.pages.filter((id) => id !== plan.hidden), rows, databases: plan.uncounted ? [] : part.databases, under: plan.shallow ? [] : part.under, sections: part.sections && !plan.unrelated };
    },
  };
});

const [little, whole] = [await testDatabase(), await testDatabase()];
const both = [little, whole] as const;
const listeners: pg.Client[] = [];
const notices: [string[], string[]] = [[], []];
afterAll(async () => {
  for (const l of listeners) await l.end();
  for (const db of both) await db.drop();
});
const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
afterEach(() => {
  Object.assign(plan, { all: false, hidden: null, uncounted: false, shallow: false, unrelated: false, broken: null });
  warned.mockClear();
});

const NOW = Date.UTC(2026, 11, 29, 12);
const [WS, OTHER] = ["w_part", "w_other"];
const PEOPLE = { u_owner: "owner", u_admin: "admin", u_mem: "member", u_gina: "guest", u_gus: "guest" } as const;
type Raw = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown>; meta?: Record<string, unknown> };
let opCount = 0;
/** Each upload comes a few milliseconds after the last. */
let clock = NOW;
const raw = ({ meta, ...o }: Raw) => ({ ...o, metadata: JSON.stringify({ opId: `o_${++opCount}`, createdAt: NOW - 1000, ...meta }) });

/** Everything stored in `app`, with moments as whether they are set: two databases never write at the same one. */
async function stored(pool: pg.Pool): Promise<Record<string, string[]>> {
  const { rows: tables } = await pool.query<{ name: string; moments: string[] }>(
    `SELECT t.table_name AS name, ARRAY(SELECT c.column_name::text FROM information_schema.columns c WHERE c.table_schema = 'app' AND c.table_name = t.table_name AND c.data_type LIKE 'timestamp%') AS moments
     FROM information_schema.tables t WHERE t.table_schema = 'app' AND t.table_type = 'BASE TABLE' ORDER BY 1`,
  );
  const out: Record<string, string[]> = {};
  for (const { name, moments } of tables) {
    const { rows } = await pool.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM app."${name}" t`);
    out[name] = rows
      .map(({ row }) => {
        // When a page went to the trash is the upload's own time, and says what a restore brings back.
        for (const m of moments) if (name !== "page" || m !== "trashed_at") row[m] = row[m] !== null;
        // Made by the database, at random.
        if (name === "notification" || name === "guest_notification") delete row["id"];
        return JSON.stringify(row);
      })
      .sort();
  }
  return out;
}

async function same(): Promise<void> {
  const [a, b] = await Promise.all(both.map((db) => stored(db.pool)));
  expect(a).toEqual(b);
  // A notice arrives after the commit that sent it, and before the answer to a later query on its connection.
  for (const l of listeners) await l.query("SELECT 1");
  expect(notices[0]).toEqual(notices[1]);
}

/** Sends the same upload to both databases, and answers what the one that read a part did. */
async function send(actor: string, ops: Raw[], { hidden = null as string | null, uncounted = false, shallow = false, unrelated = false, forGood = false } = {}): Promise<Applied> {
  const upload = parseUpload({ installId: `i_${actor}`, ops: ops.map(raw) });
  const now = (clock += 7);
  Object.assign(plan, { all: false, hidden, uncounted, shallow, unrelated });
  const a = await applyUpload(little.pool, actor, upload, { now, forGood });
  Object.assign(plan, { all: true });
  const b = await applyUpload(whole.pool, actor, upload, { now, forGood });
  expect(b.read).toBe("all");
  expect(a.results, JSON.stringify(ops)).toEqual(b.results);
  expect(a.rowWrites).toBe(b.rowWrites);
  return a;
}
const statuses = (results: readonly Result[]) => results.map((r) => r.status);

const page = (id: string, data: Record<string, unknown> = {}): Raw => ({ op: "PUT", table: "page", id, data: { workspace_id: WS, parent_id: null, sort_key: "a", title: id, kind: "page", scope: "workspace", ...data } });
const row = (id: string, database: string): Raw => page(id, { parent_id: database, kind: "row" });
const cells = (id: string, values: Record<string, unknown>): Raw => ({ op: "PATCH", table: "row_values", id, data: { cells: JSON.stringify(values) }, meta: { props: Object.keys(values) } });
const rename = (id: string, title: string): Raw => ({ op: "PATCH", table: "page", id, data: { title } });
const share = (user: string, id: string, level: string): Raw => ({ op: "PUT", table: "page_share", id: `${user}:${id}`, data: { level } });
const view = (id: string, database: string, name = "All"): string => JSON.stringify({ id, databaseId: database, name, type: "table" });
const thread = (id: string, on: string): Raw => ({ op: "PUT", table: "comment_thread", id, data: { page_id: on, block_id: "b_1", quote: "q" } });
const says = (text: string, user?: string) =>
  JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }, ...(user === undefined ? [] : [{ type: "mention", attrs: { kind: "user", targetId: user } }])] }] });
const comment = (id: string, on: string, body = says("Hello")): Raw => ({ op: "PUT", table: "comment", id, data: { thread_id: on, body } });
const star = (user: string, id: string): Raw => ({ op: "PUT", table: "favorite", id: `${user}:${id}`, data: { sort_key: "a0" } });
const linkTo = (id: string, on: string): Raw => ({ op: "PUT", table: "page_link", id, data: { page_id: on, token_hash: id.replace(/\D/g, "").padStart(64, "0") } });
const NAME = "p_name__________________";
const REL = "p_rel___________________";
const SUM = "p_sum___________________";
const joins = (id: string, from: string, to: string, by = REL): Raw => ({ op: "PUT", table: "relation_edge", id, data: { property_id: by, from_row: from, to_row: to } });
const property = (id: string, database: string, rest: Record<string, unknown>): Raw => ({
  op: "PUT",
  table: "database_property",
  id,
  data: { database_id: database, position: "a", property: JSON.stringify({ id, name: id.slice(2, 6), version: 0, deletedAt: null, ...rest }) },
});

beforeAll(async () => {
  for (const [i, db] of both.entries()) {
    const listener = new pg.Client({ connectionString: db.url });
    await listener.connect();
    // Which pages or people a notice names matters; the order it names them in doesn't.
    listener.on("notification", (n) => {
      const about = Object.entries(JSON.parse(n.payload!) as Record<string, string | string[]>).map(([kind, ids]) => [kind, Array.isArray(ids) ? [...ids].sort() : ids]);
      notices[i as 0 | 1].push(JSON.stringify(about));
    });
    await listener.query("LISTEN fw_access");
    listeners.push(listener);
    for (const ws of [WS, OTHER]) await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
    for (const [user, role] of Object.entries(PEOPLE)) {
      await db.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
      await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ($1, $2, $3, $2)", [WS, user, role]);
    }
    // The member is in both workspaces. The admin was in the other one, and left; its owner is someone else.
    await db.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_far', 'Far', 'far@example.test', true)`);
    await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, 'u_far', 'owner', NULL), ($1, 'u_mem', 'member', NULL), ($1, 'u_admin', 'member', now())", [OTHER]);
  }
  await send("u_far", [page("far", { workspace_id: OTHER }), thread("t_far", "far"), comment("c_far", "t_far"), linkTo("l_900", "far")]);
  // Two trees with pages four deep, a page of its own, and one in the member's Private section.
  const made = [
    ...["a", "b", "c"].map((id) => page(id)),
    ...[["a1", "a"], ["a2", "a1"], ["a3", "a2"], ["b1", "b"], ["b2", "b1"]].map(([id, parent]) => page(id!, { parent_id: parent })),
    page("d1", { parent_id: "a1", kind: "database" }),
    page("d2", { parent_id: "b", kind: "database" }),
    property(NAME, "d1", { type: "text" }),
    property(REL, "d1", { type: "relation", targetDatabaseId: "d2" }),
    property(SUM, "d1", { type: "formula" }),
    { op: "PUT", table: "formula_definition", id: SUM, data: { database_id: "d1", language_version: 1, source: "1" } } as Raw,
    ...[1, 2, 3].flatMap((n) => [row(`x${n}`, "d1"), row(`y${n}`, "d2")]),
    ...["x1", "x2", "x3"].map((id): Raw => ({ op: "PUT", table: "row_values", id, data: { database_id: "d1", cells: "{}" } })),
    { op: "PUT", table: "database_view", id: "v1", data: { database_id: "d1", position: "a", view: view("v1", "d1") } } as Raw,
    { op: "PUT", table: "database_view", id: "v2", data: { database_id: "d2", position: "a", view: view("v2", "d2") } } as Raw,
    joins("e1", "x1", "y1"),
    thread("t1", "a2"),
    comment("c1", "t1"),
    thread("t2", "x2"),
    comment("c2", "t2"),
    linkTo("l_1", "a1"),
    linkTo("l_2", "b2"),
    share("u_gina", "a1", "edit"),
    share("u_gus", "b", "view"),
    share("u_gus", "d2", "edit"),
  ];
  expect(new Set(statuses((await send("u_owner", made)).results))).toEqual(new Set(["applied"]));
  expect(statuses((await send("u_mem", [page("m", { scope: "private" }), page("m1", { scope: "private", parent_id: "m" }), thread("t3", "m1"), comment("c3", "t3")])).results)).toEqual(Array(4).fill("applied"));
  await same();
});

/** Pages of one test's own, called after it: `n` over `n1` over `n2`, databases `nd` (with a formula and text) and `ne` joined by a relation, two rows in each, a view of `ne`. */
async function grove(n: string): Promise<void> {
  const rel = `p_${n}`.padEnd(24, "_");
  const { results } = await send("u_owner", [
    { op: "PATCH", table: "workspace", id: WS, data: { links_enabled: 1 } },
    page(n),
    page(`${n}1`, { parent_id: n }),
    page(`${n}2`, { parent_id: `${n}1` }),
    page(`${n}d`, { parent_id: `${n}1`, kind: "database" }),
    page(`${n}e`, { parent_id: n, kind: "database" }),
    property(rel, `${n}d`, { type: "relation", targetDatabaseId: `${n}e` }),
    property(`p_f${n}`.padEnd(24, "_"), `${n}d`, { type: "formula" }),
    property(`p_t${n}`.padEnd(24, "_"), `${n}d`, { type: "text" }),
    { op: "PUT", table: "formula_definition", id: `p_f${n}`.padEnd(24, "_"), data: { database_id: `${n}d`, language_version: 1, source: "1" } },
    ...[1, 2].flatMap((i) => [row(`${n}x${i}`, `${n}d`), row(`${n}y${i}`, `${n}e`)]),
    { op: "PUT", table: "row_values", id: `${n}x1`, data: { database_id: `${n}d`, cells: "{}" } },
    { op: "PUT", table: "database_view", id: `${n}v`, data: { database_id: `${n}e`, position: "a", view: view(`${n}v`, `${n}e`) } },
    thread(`${n}t`, `${n}2`),
    comment(`${n}c`, `${n}t`),
    share("u_gina", `${n}1`, "edit"),
  ]);
  expect(new Set(statuses(results))).toEqual(new Set(["applied"]));
}

describe("positive", () => {
  it("reads a few pages for what people save all day", async () => {
    await grove("q");
    const saves: Array<[string, Raw[]]> = [
      ["u_owner", [rename("q2", "Three")]],
      ["u_mem", [page("q3", { parent_id: "q2" })]],
      ["u_mem", [row("qx3", "qd"), { op: "PUT", table: "row_values", id: "qx3", data: { database_id: "qd", cells: "{}" } }, joins("q_e", "qx3", "qy1", "p_q".padEnd(24, "_"))]],
      ["u_gina", [thread("q_t", "q2"), comment("q_c", "q_t")]],
      ["u_gina", [star("u_gina", "q2"), { op: "PATCH", table: "guest_page", id: "u_gina:q2", data: { title: "By a guest" } }]],
      ["u_admin", [{ op: "PATCH", table: "database_view", id: "qv", data: { view: view("qv", "qe", "Renamed") } }, linkTo("l_5001", "q2")]],
    ];
    for (const [me, ops] of saves) {
      const { read, results } = await send(me, ops);
      expect([read, ...statuses(results)]).toEqual(["part", ...ops.map(() => "applied")]);
    }
    await same();
  });
});

/** What of these is in the trash, shared with u_gina, or gone, as stored where a part was read. */
const state = async (ids: string[]): Promise<Record<string, string>> => {
  const { rows } = await little.pool.query<{ id: string; at: string }>(
    `SELECT i.id, CASE WHEN p.id IS NULL THEN 'gone' ELSE concat_ws(' ', p.scope, CASE WHEN p.trashed_at IS NOT NULL THEN 'trashed' END, (SELECT level FROM app.guest_page g WHERE g.page_id = p.id AND g.user_id = 'u_gina')) END AS at
     FROM unnest($1::text[]) i(id) LEFT JOIN app.page p ON p.id = i.id`,
    [ids],
  );
  return Object.fromEntries(rows.map((r) => [r.id, r.at]));
};
const everyone = (ids: string[], at: string) => Object.fromEntries(ids.map((id) => [id, at]));
const patch = (id: string, data: Record<string, unknown>): Raw => ({ op: "PATCH", table: "page", id, data });

describe("positive: changes to all that is under a page", () => {
  it("trashes, restores, shares, moves and deletes everything under a page, pages inside a table's row too", async () => {
    await grove("z");
    // In the row: a page, with one in it. `z1` is shared with u_gina, and `z` isn't.
    await send("u_owner", [page("zin", { parent_id: "zx1" }), page("zin2", { parent_id: "zin" })]);
    const pages = ["z1", "z2", "zd", "zin", "zin2"];
    const steps: Array<[string, Raw[], string, string]> = [
      ["trashed", [patch("z1", { trashed_at: "x" })], "workspace trashed edit", "workspace trashed"],
      ["restored", [patch("z1", { trashed_at: null })], "workspace edit", "workspace"],
      ["shared", [share("u_gina", "z1", "view")], "workspace view", "workspace"],
      ["moved", [patch("z1", { parent_id: "b" })], "workspace view", "workspace"],
      ["not shared", [{ op: "DELETE", table: "page_share", id: "u_gina:z1" }], "workspace", "workspace"],
      ["trashed with what is above it", [patch("z1", { parent_id: "z" }), patch("z", { trashed_at: "x" })], "workspace trashed", "workspace trashed"],
      ["deleted", [{ op: "DELETE", table: "page", id: "z" }], "gone", "gone"],
    ];
    for (const [what, ops, at, rowAt] of steps) {
      const { read, results } = await send("u_owner", ops, { forGood: true });
      expect([what, read, ...statuses(results)]).toEqual([what, "part", ...ops.map(() => "applied")]);
      expect([what, await state(pages)]).toEqual([what, everyone(pages, at)]);
      expect([what, await state(["zx1", "zx2"])]).toEqual([what, everyone(["zx1", "zx2"], rowAt)]);
      await same();
    }
  });

  it("takes a page into and out of Private with its tables, and their relations to each other", async () => {
    await grove("s");
    await send("u_owner", [{ op: "DELETE", table: "page_share", id: "u_gina:s1" }]);
    for (const scope of ["private", "workspace"]) {
      const { read, results } = await send("u_owner", [patch("s", { scope })]);
      expect([read, ...statuses(results)]).toEqual(["part", "applied"]);
      expect(await state(["s", "s1", "s2", "sd", "se", "sx1", "sy2"])).toEqual(everyone(["s", "s1", "s2", "sd", "se", "sx1", "sy2"], scope));
      await same();
    }
  });

  it("restores what went to the trash with a page, and not what was there before it", async () => {
    await grove("w");
    for (const id of ["w2", "w1"]) await send("u_owner", [patch(id, { trashed_at: "x" })]);
    expect((await send("u_owner", [patch("w1", { trashed_at: null })])).read).toBe("part");
    expect(await state(["w1", "wd", "w2"])).toEqual({ w1: "workspace edit", wd: "workspace edit", w2: "workspace trashed edit" });
    await same();
  });

  it("decides several of them in one upload, each from what those before it left", async () => {
    await grove("k");
    const { read, results } = await send("u_owner", [
      patch("k2", { parent_id: "c" }),
      page("knew", { parent_id: "k2" }),
      patch("k1", { trashed_at: "x" }),
      patch("k1", { trashed_at: null }),
      patch("k2", { parent_id: "k1" }),
      patch("k1", { parent_id: "knew" }),
      share("u_gus", "k2", "view"),
      patch("k", { trashed_at: "x" }),
    ]);
    expect(read).toBe("part");
    // The last move but one would put a page under itself, by way of a page made and one moved since.
    expect(statuses(results)).toEqual([...Array(5).fill("applied"), "rejected:cycle", "applied", "applied"]);
    expect(await state(["k", "k1", "k2", "knew", "kd", "ke"])).toEqual({ ...everyone(["k", "ke"], "workspace trashed"), ...everyone(["k1", "k2", "knew", "kd"], "workspace trashed edit") });
    await same();
  });
});

describe("negative", () => {
  it("starts again with everything when a page it needs wasn't read, whatever asked for it, and stores the same", async () => {
    const cases: Array<[string, string, Raw[]]> = [
      ["the page itself", "g2", [rename("g2", "Again")]],
      ["a new page's parent", "g2", [page("g3", { parent_id: "g2" })]],
      ["a new page's own id", "g4", [page("g4")]],
      ["a row", "gy1", [{ op: "PUT", table: "row_values", id: "gy1", data: { cells: "{}" } }]],
      ["a view's database", "gv", [{ op: "PATCH", table: "database_view", id: "gv", data: { position: "g" } }]],
      ["the other end of a link between rows", "gy2", [joins("g_e", "gx1", "gy2", "p_g".padEnd(24, "_"))]],
      ["the ends of a stored link between rows", "g_e", [{ op: "DELETE", table: "relation_edge", id: "g_e" }]],
      ["the page of a thread", "gt", [comment("g_c", "gt")]],
      ["the page of a comment", "gc", [{ op: "PATCH", table: "comment", id: "gc", data: { body: says("Edited") } }]],
      ["a starred page", "g2", [star("u_owner", "g2")]],
      ["a link's page", "g2", [linkTo("l_5002", "g2")]],
    ];
    await grove("g");
    for (const [what, hidden, ops] of cases) {
      warned.mockClear();
      const { read, results } = await send("u_owner", ops, { hidden });
      expect([what, read, ...statuses(results)]).toEqual([what, "part, then all", ...ops.map(() => "applied")]);
      expect(warned).toHaveBeenCalledTimes(1);
      await same();
    }
    warned.mockClear();
    expect((await send("u_owner", [row("gy3", "ge")], { uncounted: true })).read).toBe("part, then all");
    await same();
    // The log says what kind of change it was, and names nothing.
    expect(warned.mock.calls[0]![0]).toMatch(/\(PUT page\)$/);
    expect(warned.mock.calls[0]![0]).not.toMatch(/\b(gy3|ge|w_part|u_owner)\b/);
  });

  it("starts again with everything when what is under a page wasn't read, whatever change reaches it, and stores the same", async () => {
    await grove("u");
    const cases: Array<[string, Raw[], object]> = [
      ["trash", [patch("u1", { trashed_at: "x" })], { shallow: true }],
      ["restore", [patch("u1", { trashed_at: null })], { shallow: true }],
      ["move", [patch("u1", { parent_id: "c" })], { shallow: true }],
      ["a new parent", [patch("u1", { parent_id: "u" })], { hidden: "u" }],
      ["share", [share("u_gus", "u1", "view")], { shallow: true }],
      ["stop sharing", [{ op: "DELETE", table: "page_share", id: "u_gus:u1" }, { op: "DELETE", table: "page_share", id: "u_gina:u1" }], { shallow: true }],
      ["the related database", [patch("u1", { scope: "private", parent_id: null })], { unrelated: true }],
      ["another section", [patch("u", { scope: "private" })], { shallow: true }],
      ["a relation's other database", [property("p_other".padEnd(24, "_"), "d1", { type: "relation", targetDatabaseId: "d2" })], { hidden: "d2" }],
      ["trash first", [patch("u1", { trashed_at: "x" })], { shallow: true }],
      ["delete", [{ op: "DELETE", table: "page", id: "u1" }], { shallow: true }],
    ];
    for (const [what, ops, left] of cases) {
      warned.mockClear();
      const { read, results } = await send("u_owner", ops, { ...left, forGood: true });
      // One table alone can't go to another section from the one it is related to: that is what reading it is for.
      const refused = what === "the related database";
      expect([what, read, ...statuses(results)]).toEqual([what, "part, then all", ...ops.map(() => (refused ? "rejected:invalid" : "applied"))]);
      expect(warned).toHaveBeenCalledTimes(1);
      await same();
    }
  });

  it("refuses to split related tables between sections, from either side, by a deleted relation that kept its links too", async () => {
    await grove("j");
    await send("u_owner", [{ op: "DELETE", table: "page_share", id: "u_gina:j1" }]);
    for (const id of ["j1", "je"]) {
      const { read, results } = await send("u_owner", [patch(id, { scope: "private", parent_id: null })]);
      expect([id, read, results[0]!.status]).toEqual([id, "part", "rejected:invalid"]);
      expect(results[0]!.reason).toMatch(/relation/);
    }
    const rel = "p_j".padEnd(24, "_");
    const deleted = JSON.stringify({ id: rel, name: "Rel", version: 1, deletedAt: "2026-12-29T12:00:00Z", type: "relation", targetDatabaseId: "je" });
    const settled = await send("u_owner", [joins("j_e", "jx1", "jy1", rel), { op: "PATCH", table: "database_property", id: rel, data: { property: deleted } }]);
    expect(statuses(settled.results)).toEqual(["applied", "applied"]);
    for (const id of ["j1", "je"]) {
      const { read, results } = await send("u_owner", [patch(id, { scope: "private", parent_id: null })]);
      expect([id, read, results[0]!.status]).toEqual([id, "part", "rejected:invalid"]);
    }
    // Named apart in one upload, neither may go first.
    expect(statuses((await send("u_owner", [patch("jd", { scope: "private", parent_id: null }), patch("je", { scope: "private", parent_id: null })])).results)).toEqual(["rejected:invalid", "rejected:invalid"]);
    await same();
  });

  it("answers for a property no one could read as it does with everything read, and keeps what was sent beside it", async () => {
    const id = "p_odd".padEnd(24, "_");
    for (const written of ["{", "null", "7", "[]", undefined, { targetDatabaseId: 5 }, { targetDatabaseId: "a\u0000b" }, JSON.stringify({ id, name: "Odd", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "nowhere" }), JSON.stringify({ id, name: "Odd", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "far" })]) {
      const { read, results } = await send("u_owner", [rename("c", "Beside"), { op: "PUT", table: "database_property", id, data: { database_id: "d1", position: "a", ...(written === undefined ? {} : { property: written }) } }]);
      expect([read, results[0]!.status]).toEqual(["part", "applied"]);
      expect(results[1]!.status).toMatch(/^rejected:/);
    }
    await same();
  });

  it("takes back what it wrote and told people before it found a page missing", async () => {
    await grove("l");
    const ops = [
      page("late1"),
      rename("late1", "Late"),
      // Written out for these: the page, then a comment, and a notification to whoever it mentions.
      thread("t_late", "late1"),
      comment("c_late", "t_late", says("See", "u_mem")),
      { op: "PATCH", table: "page_link", id: "l_late", data: { revoked_at: "x" } } as Raw,
      star("u_owner", "late1"),
      // A parent is first asked for when its page is made, which is after all that.
      page("late2", { parent_id: "l2" }),
    ];
    const { read, results } = await send("u_owner", ops, { hidden: "l2" });
    expect(read).toBe("part, then all");
    expect(statuses(results)).toEqual(["applied", "applied", "applied", "applied", "rejected:not_found", "applied", "applied"]);
    await same();
    expect((await little.pool.query("SELECT count(*)::int AS n FROM app.notification WHERE comment_id = 'c_late'")).rows).toEqual([{ n: 1 }]);
    // The ledger still answers a retry.
    expect((await little.pool.query("SELECT count(*)::int AS n FROM app.write_ledger WHERE status = 'pending'")).rows).toEqual([{ n: 0 }]);
  });

  it("passes on an error that isn't about what was read, with nothing stored", async () => {
    const before = await stored(little.pool);
    const upload = parseUpload({ installId: "i_error", ops: [raw(rename("a", "Lost"))] });
    const error = new Error("the import failed");
    await expect(applyUpload(little.pool, "u_owner", upload, { now: NOW, within: () => Promise.reject(error) })).rejects.toBe(error);
    expect(await stored(little.pool)).toEqual(before);
    expect(warned).not.toHaveBeenCalled();
  });

  it("passes on an error from the first reading too, instead of trying again as if a page were missing", async () => {
    const before = await stored(little.pool);
    const upload = parseUpload({ installId: "i_error", ops: [raw(rename("a", "Lost"))] });
    plan.broken = new Error("the database went away");
    await expect(applyUpload(little.pool, "u_owner", upload, { now: NOW })).rejects.toBe(plan.broken);
    expect(await stored(little.pool)).toEqual(before);
    expect(warned).not.toHaveBeenCalled();
  });

  it("doesn't read a page of another workspace, named or above one that is", async () => {
    const client = await little.pool.connect();
    try {
      const { world } = await loadPart(client, [WS], { pages: ["far", "a", "nowhere"], rows: new Map([["comment", ["c_far"]]]), databases: [], under: ["far"], sections: true });
      expect([world.pages.get("far"), world.pages.get("nowhere"), world.pages.get("a")?.workspaceId]).toEqual([undefined, undefined, WS]);
    } finally {
      client.release();
    }
  });
});

describe("edge cases", () => {
  it("still finds a page missing after more changes than the page map keeps apart", async () => {
    await grove("m_");
    const ops = [...Array.from({ length: 150 }, (_, i) => page(`many${i}`, { parent_id: i === 0 ? "m_2" : `many${i - 1}` })), page("many_e", { parent_id: "m_e" })];
    expect((await send("u_owner", ops, { hidden: "m_e" })).read).toBe("part, then all");
    await same();
    // And with nothing hidden, that many are decided from what they named.
    const again = Array.from({ length: 150 }, (_, i) => rename(`many${i}`, `Again ${i}`));
    expect((await send("u_owner", [...again, page("many_last", { parent_id: "many149" })])).read).toBe("part");
    await same();
  });

  it("counts a database's rows and those made in the same upload, but not refused ones, toward the most it may hold", async () => {
    for (const db of both) {
      await db.pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind) VALUES ('full', $1, 'Full', 'a', 'database')", [WS]);
      await db.pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key, kind, trashed_at) SELECT 'f' || n, $1, 'full', '', 'a', 'row', CASE WHEN n = 1 THEN now() END FROM generate_series(1, 49998) n", [WS]);
    }
    // One with an id that is taken, which must not count.
    const { read, results } = await send("u_owner", [row("full1", "full"), row("a", "full"), row("full2", "full"), row("full3", "full")]);
    expect(read).toBe("part");
    expect(statuses(results)).toEqual(["applied", "rejected:invalid", "applied", "rejected:too_large"]);
    // Full now: a row can be made in the place of one deleted in the same upload, and no more than that.
    const swapped = await send("u_owner", [row("full4", "full"), { op: "DELETE", table: "page", id: "f1" }, row("full5", "full"), row("full6", "full")], { forGood: true });
    expect(swapped.read).toBe("part");
    expect(statuses(swapped.results)).toEqual(["rejected:too_large", "applied", "applied", "rejected:too_large"]);
    await Promise.all(both.map((db) => db.pool.query("DELETE FROM app.page WHERE id = 'full'")));
    await same();
  }, 60_000);

  it("reaches pages a hundred deep, and reads everything rather than ask level after level past the most", async () => {
    await send("u_owner", Array.from({ length: 100 }, (_, i) => page(`deep${i}`, { parent_id: i === 0 ? null : `deep${i - 1}` })));
    expect(await send("u_owner", [share("u_gina", "deep0", "view"), patch("deep0", { trashed_at: "x" })])).toMatchObject({ read: "part", results: [{ status: "applied" }, { status: "applied" }] });
    expect(await state(["deep99"])).toEqual({ deep99: "workspace trashed view" });
    // From the second page down there are MAX_LEVELS pages, each asked for those under it; from the first, one more.
    await send("u_owner", Array.from({ length: MAX_LEVELS + 1 }, (_, i) => page(`down${i}`, { parent_id: i === 0 ? null : `down${i - 1}` })));
    expect((await send("u_owner", [patch("down1", { trashed_at: "x" })])).read).toBe("part");
    expect((await send("u_owner", [share("u_gina", "down0", "view")])).read).toBe("part, then all");
    expect(await state([`down${MAX_LEVELS}`])).toEqual({ [`down${MAX_LEVELS}`]: "workspace trashed view" });
    await same();
  });

  it("asks the database as many questions for two hundred changes as for one", async () => {
    await send("u_owner", Array.from({ length: 200 }, (_, i) => page(`ask${i}`)));
    const asked = async (ops: Raw[]): Promise<number> => {
      let n = 0;
      plan.all = false;
      const client = await little.pool.connect();
      const counted = { query: (text: string, values?: unknown[]) => (n++, client.query(text, values)) } as unknown as pg.ClientBase;
      try {
        const part = (await import("./part.ts")).partOf("u_owner", parseUpload({ installId: "i_ask", ops: ops.map(raw) }))!;
        await loadPart(counted, [WS], part);
        return n;
      } finally {
        client.release();
      }
    };
    const one = await asked([patch("ask0", { trashed_at: "x" })]);
    expect(one).toBeLessThan(12);
    expect(await asked(Array.from({ length: 200 }, (_, i) => patch(`ask${i}`, { trashed_at: "x" })))).toBe(one);
  });

  it("decides an upload that names no page without reading any", async () => {
    expect(await send("u_owner", [{ op: "PATCH", table: "workspace", id: WS, data: { name: "Named" } }])).toMatchObject({ read: "part", results: [{ status: "applied" }] });
    await same();
  });

  it("decides one upload over two workspaces, and doesn't let a page of one go under a page of the other", async () => {
    await send("u_far", [page("far9", { workspace_id: OTHER })]);
    const { read, results } = await send("u_mem", [rename("far9", "Both"), page("both1"), page("both2", { workspace_id: OTHER, parent_id: "far9" }), page("both3", { parent_id: "far9" }), page("both4", { workspace_id: OTHER, parent_id: "both1" })]);
    expect(read).toBe("part");
    expect(statuses(results).map((s) => s === "applied")).toEqual([true, true, true, false, false]);
    await same();
  });

  it("refuses a parent no page could have, and keeps what was sent beside it", async () => {
    for (const [i, [parent, kind]] of ([["a\u0000b", "page"], ["a\u0000b", "row"], ["a\ud800", "page"], ["", "page"], [" ", "page"], ["x".repeat(500), "row"], ["\u{1f9ea}", "page"]] as const).entries()) {
      const { results } = await send("u_owner", [page(`beside${i}`), page(`odd${i}`, { parent_id: parent, kind })]);
      expect(results[0]!.status).toBe("applied");
      expect(results[1]!.status).toMatch(/^rejected:/);
    }
    await same();
  });

  it("reads what is under a page for whoever asks about it first, when that is the page being deleted", async () => {
    await send("u_owner", [page("q9"), page("q91", { parent_id: "q9" }), patch("q9", { trashed_at: "x" })]);
    const found: number[] = [];
    const upload = parseUpload({ installId: "i_first", ops: [raw({ op: "DELETE", table: "page", id: "q9" })] });
    for (const db of both) {
      plan.all = db === whole;
      const { read } = await applyUpload(db.pool, "u_owner", upload, { now: NOW, forGood: true, first: (view) => void found.push(view.children("q9").length) });
      expect(read).toBe(plan.all ? "all" : "part");
    }
    expect(found).toEqual([1, 1]);
    await same();
  });

  it("reads everything when whoever calls asks first about pages the upload names nothing of", async () => {
    let asked = 0;
    const upload = parseUpload({ installId: "i_first", ops: [raw(rename("a", "First"))] });
    const { read } = await applyUpload(little.pool, "u_owner", upload, { now: NOW, first: (view) => void (asked = view.children("a").length) });
    expect([read, asked > 0]).toEqual(["part, then all", true]);
    await applyUpload(whole.pool, "u_owner", upload, { now: NOW });
    await same();
  });
});

/** A fixed pseudo-random sequence, so a failure can be replayed. */
function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * n);
  };
}

/** Last, as it leaves little where it was: it moves, trashes and deletes the pages the tests above use. */
describe("positive: at random", () => {
  it("answers and stores the same for random uploads of every kind, from everyone, several changes in each", async () => {
    const next = random(29);
    /** One of these, as often as not one of the last few: what was planted lately is still where it can be changed. */
    const pick = <T,>(items: readonly T[]): T => items[items.length > 12 && next(2) === 0 ? items.length - 1 - next(8) : next(items.length)]!;
    const pages = ["a", "b", "c", "a1", "a2", "a3", "b1", "b2", "m", "m1", "d1", "d2", "x1", "y1", "far", "nowhere"];
    const databases = ["d1", "d2", "d1", "d2", "a", "far", "nowhere"];
    const rowIds = ["x1", "x2", "x3", "y1", "y2", "y3", "a", "nowhere"];
    const threads = ["t1", "t2", "t3", "t_far", "t_none"];
    const comments = ["c1", "c2", "c3", "c_far", "c_none"];
    const [views, edges, links] = [["v1", "v2", "v_none"], ["e1", "e_none"], ["l_1", "l_2", "l_900", "l_none"]];
    // What is stored now, for the changes that chance alone would seldom get right.
    let now = { trashed: ["nowhere"], relations: [{ id: REL, target: "d2" }], formulas: [{ id: SUM, rev: 0 }] };
    const look = async () => {
      const { rows } = await whole.pool.query<typeof now>(
        `SELECT ARRAY(SELECT id FROM app.page WHERE trashed_at IS NOT NULL AND id <> ALL($1) ORDER BY id) AS trashed,
           (SELECT jsonb_agg(jsonb_build_object('id', id, 'target', property->>'targetDatabaseId') ORDER BY created) FROM (SELECT id, property, row_number() OVER (ORDER BY updated_at, id) AS created FROM app.database_property WHERE property->>'type' = 'relation') p) AS relations,
           (SELECT jsonb_agg(jsonb_build_object('id', id, 'rev', rev) ORDER BY updated_at) FROM app.formula_definition) AS formulas`,
        [["a", "b", "c", "a1", "a2", "a3", "b1", "b2", "m", "m1", "d1", "d2", "x1", "x2", "y1", "y2", "far"]],
      );
      now = rows[0]!;
    };
    const groves: string[] = [];
    const plant = async (n: string) => {
      await grove(n);
      groves.push(n);
      pages.push(n, `${n}1`, `${n}2`, `${n}d`, `${n}e`);
      databases.push(`${n}d`, `${n}e`, `${n}d`, `${n}e`);
      rowIds.push(...[1, 2].flatMap((i) => [`${n}x${i}`, `${n}y${i}`]));
      threads.push(`${n}t`);
      comments.push(`${n}c`);
      views.push(`${n}v`);
    };
    let made = 100;
    const fresh = (prefix: string, into: string[]): string => {
      const id = `${prefix}${++made}`;
      into.push(id);
      return id;
    };
    /** Each kind of change, for `me`; a change of role is the one read in whole. */
    const kinds: Record<string, { whole?: true; make: (me: string) => Raw }> = {
      rename: { make: () => rename(pick([...pages, ...rowIds]), `t${next(99)}`) },
      order: { make: () => ({ op: "PATCH", table: "page", id: pick(pages), data: { sort_key: `k${next(99)}`, icon: "x" } }) },
      guestRename: { make: (me) => ({ op: "PATCH", table: "guest_page", id: `${pick([me, me, "u_gina"])}:${pick(pages)}`, data: { title: `g${next(99)}` } }) },
      page: { make: () => page(next(8) === 0 ? pick(pages) : fresh("n", pages), { parent_id: pick([null, ...pages]), scope: pick(["workspace", "workspace", "private"]) }) },
      guestPage: { make: (me) => ({ op: "PUT", table: "guest_page", id: `${me}:${fresh("n", pages)}`, data: { workspace_id: WS, parent_id: pick(pages), sort_key: "g" } }) },
      database: { make: () => page(fresh("d", databases), { parent_id: pick([null, "a", "b1", "m"]), kind: "database", scope: pick(["workspace", "workspace", "private"]) }) },
      row: { make: () => row(fresh("r", rowIds), pick(databases)) },
      cells: {
        make: () => {
          const n = groves.at(-1)!;
          return next(2) === 0 ? cells(`${n}x1`, { [`p_t${n}`.padEnd(24, "_")]: pick(["one", "two", 5]) }) : cells(pick(rowIds), { [NAME]: "three" });
        },
      },
      newCells: { make: () => ({ op: "PUT", table: "row_values", id: pick(rowIds), data: { database_id: pick(databases), cells: "{}" } }) },
      view: {
        make: () => {
          const database = pick(databases);
          const id = fresh("v", views);
          return { op: "PUT", table: "database_view", id, data: { database_id: database, position: "b", view: view(id, database) } };
        },
      },
      viewPlace: { make: () => ({ op: "PATCH", table: "database_view", id: pick(views), data: { position: `p${next(9)}` } }) },
      viewGone: { make: () => ({ op: "DELETE", table: "database_view", id: pick(views) }) },
      edge: {
        make: () => {
          // The newest planted: its first table's row to its second's, as often as any two rows.
          const [n, i] = [groves.at(-1)!, next(2) + 1];
          return next(2) === 0 ? joins(fresh("e", edges), `${n}x${i}`, `${n}y${next(2) + 1}`, `p_${n}`.padEnd(24, "_")) : joins(fresh("e", edges), pick(rowIds), pick(rowIds));
        },
      },
      edgeGone: { make: () => ({ op: "DELETE", table: "relation_edge", id: pick(edges) }) },
      thread: { make: () => thread(fresh("t", threads), pick(pages)) },
      resolve: { make: () => ({ op: "PATCH", table: "comment_thread", id: pick(threads), data: { resolved_at: pick([null, "2026-12-29T12:00:00Z"]) } }) },
      threadGone: { make: () => ({ op: "DELETE", table: "comment_thread", id: pick([`${groves.at(-1)}t`, pick(threads)]) }) },
      comment: { make: () => comment(fresh("c", comments), pick(threads), says("Hi", pick(Object.keys(PEOPLE)))) },
      commentEdit: { make: () => ({ op: "PATCH", table: "comment", id: pick(comments), data: { body: says("Edited", pick(Object.keys(PEOPLE))) } }) },
      commentGone: { make: () => ({ op: "DELETE", table: "comment", id: pick(comments) }) },
      star: { make: (me) => star(pick([me, me, me, "u_mem"]), pick(pages)) },
      starMove: { make: (me) => ({ op: "PATCH", table: "favorite", id: `${me}:${pick(pages)}`, data: { sort_key: "a5" } }) },
      starGone: { make: (me) => ({ op: "DELETE", table: "favorite", id: `${me}:${pick(pages)}` }) },
      link: { make: () => linkTo(`l_${++made}`, pick(pages)) },
      linkGone: { make: () => ({ op: "PATCH", table: "page_link", id: pick(links), data: { revoked_at: "2026-12-29T12:00:00Z" } }) },
      linksSwitch: { make: () => ({ op: "PATCH", table: "workspace", id: WS, data: { links_enabled: pick([0, 1, 1]) } }) },
      name: { make: () => ({ op: "PATCH", table: "workspace", id: pick([WS, OTHER]), data: { name: `w${next(9)}` } }) },
      move: { make: () => ({ op: "PATCH", table: "page", id: pick(pages), data: { parent_id: pick([null, ...pages]) } }) },
      // Twice as often restored as trashed, so that most of the pages stay where the other kinds can reach them.
      trash: { make: () => ({ op: "PATCH", table: "page", id: pick([...pages, ...rowIds]), data: { trashed_at: next(3) === 0 ? "x" : null } }) },
      guestTrash: { make: (me) => ({ op: "PATCH", table: "guest_page", id: `${me}:${pick(pages)}`, data: { trashed_at: next(3) === 0 ? "x" : null } }) },
      share: { make: () => share(pick(["u_gina", "u_gus"]), pick(pages), pick(["view", "comment", "edit"])) },
      unshare: { make: () => ({ op: "DELETE", table: "page_share", id: `${pick(["u_gina", "u_gus"])}:${pick(pages)}` }) },
      section: { make: () => ({ op: "PATCH", table: "page", id: pick([...pages, "d1", "d2"]), data: { scope: pick(["workspace", "workspace", "private"]), ...(next(2) === 0 ? {} : { parent_id: pick([null, ...pages]) }) } }) },
      // Only what the test made is deleted for good, with whatever was moved under it; it has to be in the trash already.
      gone: { make: () => ({ op: "DELETE", table: "page", id: pick([...now.trashed, "a", "nowhere"]) }) },
      property: { make: () => property(fresh("p_", []).padEnd(24, "_"), pick(databases), { type: "number", format: "plain" }) },
      relation: {
        make: () => property(`p_${++made}`.padEnd(24, "_"), pick(databases), { type: "relation", targetDatabaseId: pick(databases) }),
      },
      relationGone: {
        make: () => {
          const { id, target } = pick(now.relations);
          const deletedAt = pick([null, "2026-12-29T12:00:00Z"]);
          return { op: "PATCH", table: "database_property", id, data: { property: JSON.stringify({ id, name: "Again", version: 1, deletedAt, type: "relation", targetDatabaseId: pick([target, target, pick(databases)]) }) } };
        },
      },
      formula: { 
        make: () => {
          const { id, rev } = pick(now.formulas);
          return { op: "PATCH", table: "formula_definition", id: pick([id, id, NAME]), data: { source: `${next(9)}` }, meta: { baseRev: pick([rev, rev, 99]) } };
        },
      },
      role: { whole: true, make: () => ({ op: "PATCH", table: "workspace_member", id: `u_gina:${WS}`, data: { role: pick(["guest", "guest", "member"]) } }) },
    };
    const partly = Object.keys(kinds).filter((k) => kinds[k]!.whole !== true);
    const seen = new Map<string, Set<string>>(Object.keys(kinds).map((k) => [k, new Set()]));
    const reads = { part: 0, all: 0 };
    for (let i = 0; i < 600; i++) {
      if (i % 40 === 0) await plant(`h${i}_`);
      await look();
      const me = pick(["u_owner", "u_owner", "u_admin", "u_mem", "u_mem", "u_gina", "u_gus"]);
      const from = next(5) === 0 ? Object.keys(kinds) : partly;
      // The first uploads take each kind in turn, so that none is left to chance.
      const chosen = [...(i < 2 * from.length ? [from[i % from.length]!] : []), ...Array.from({ length: next(5) }, () => pick(from)), pick(from)];
      const { results, read } = await send(me, chosen.map((k) => kinds[k]!.make(me)), { forGood: true });
      const whole = chosen.some((k) => kinds[k]!.whole === true);
      expect(read, chosen.join()).toBe(whole ? "all" : "part");
      reads[whole ? "all" : "part"]++;
      if (!whole) results.forEach((r, at) => seen.get(chosen[at]!)!.add(r.status));
      else chosen.forEach((k) => kinds[k]!.whole === true && seen.get(k)!.add("sent"));
      if (i % 50 === 49) await same();
    }
    await same();
    expect(warned).not.toHaveBeenCalled();
    expect(reads.part).toBeGreaterThan(450);
    expect(reads.all).toBeGreaterThan(10);
    // Each kind was both done and refused, but for the two nobody is refused.
    const lacking = partly.filter((k) => !seen.get(k)!.has("applied") || (![...seen.get(k)!].some((s) => s.startsWith("rejected")) && !["starGone", "starMove"].includes(k)));
    expect(lacking.map((k) => [k, ...seen.get(k)!])).toEqual([]);
    for (const k of Object.keys(kinds)) expect(seen.get(k)!.size, k).toBeGreaterThan(0);
  }, 120_000);
});
