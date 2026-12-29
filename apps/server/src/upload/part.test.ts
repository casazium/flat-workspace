import { testDatabase } from "@workspace/db/testing";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { applyUpload, type Applied, type Result } from "./apply.ts";
import { parseUpload } from "./parse.ts";
import { loadPart, type Part } from "./store.ts";

/**
 * An upload decided from the pages it needs gives what one decided from every page does (decision 0187). Two databases
 * hold the same; each upload goes to both, to one with only its part read and to the other with everything, and every
 * answer, every stored row and every notice to the page service must be the same.
 *
 * What makes the comparison mean something is `read`: an upload that needed more than it named reads everything in the
 * end, and would agree whatever was wrong. So each upload must have been decided the way it should.
 */

/** What the planner is made to do: as it does, always read everything, or leave out a page, as a mistake in it would. */
const plan = vi.hoisted(() => ({ all: false, hidden: null as string | null, uncounted: false, broken: null as Error | null }));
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
      return { pages: part.pages.filter((id) => id !== plan.hidden), rows, databases: plan.uncounted ? [] : part.databases };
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
  Object.assign(plan, { all: false, hidden: null, uncounted: false, broken: null });
  warned.mockClear();
});

const NOW = Date.UTC(2026, 11, 29, 12);
const [WS, OTHER] = ["w_part", "w_other"];
const PEOPLE = { u_owner: "owner", u_admin: "admin", u_mem: "member", u_gina: "guest", u_gus: "guest" } as const;
type Raw = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown>; meta?: Record<string, unknown> };
let opCount = 0;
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
        for (const m of moments) row[m] = row[m] !== null;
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
async function send(actor: string, ops: Raw[], { hidden = null as string | null, uncounted = false } = {}): Promise<Applied> {
  const upload = parseUpload({ installId: `i_${actor}`, ops: ops.map(raw) });
  Object.assign(plan, { all: false, hidden, uncounted });
  const a = await applyUpload(little.pool, actor, upload, { now: NOW });
  Object.assign(plan, { all: true });
  const b = await applyUpload(whole.pool, actor, upload, { now: NOW });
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

/** Pages of one test's own, called after it: `n` over `n1` over `n2`, databases `nd` and `ne` joined by a relation, two rows in each, a view of `ne`. */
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
    ...[1, 2].flatMap((i) => [row(`${n}x${i}`, `${n}d`), row(`${n}y${i}`, `${n}e`)]),
    { op: "PUT", table: "database_view", id: `${n}v`, data: { database_id: `${n}e`, position: "a", view: view(`${n}v`, `${n}e`) } },
    thread(`${n}t`, `${n}2`),
    comment(`${n}c`, `${n}t`),
    share("u_gina", `${n}1`, "edit"),
  ]);
  expect(new Set(statuses(results))).toEqual(new Set(["applied"]));
}

/** A fixed pseudo-random sequence, so a failure can be replayed. */
function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return Math.floor((state / 2 ** 31) * n);
  };
}

describe("positive", () => {
  it("answers and stores the same for random uploads of every kind, from everyone, several changes in each", async () => {
    const next = random(29);
    const pick = <T,>(items: readonly T[]): T => items[next(items.length)]!;
    const pages = ["a", "b", "c", "a1", "a2", "a3", "b1", "b2", "m", "m1", "d1", "d2", "x1", "y1", "far", "nowhere"];
    const databases = ["d1", "d2", "d1", "d2", "a", "far", "nowhere"];
    const rowIds = ["x1", "x2", "x3", "y1", "y2", "y3", "a", "nowhere"];
    const threads = ["t1", "t2", "t3", "t_far", "t_none"];
    const comments = ["c1", "c2", "c3", "c_far", "c_none"];
    const [views, edges, links] = [["v1", "v2", "v_none"], ["e1", "e_none"], ["l_1", "l_2", "l_900", "l_none"]];
    let made = 100;
    const fresh = (prefix: string, into: string[]): string => {
      const id = `${prefix}${++made}`;
      into.push(id);
      return id;
    };
    /** Each kind of change, for `me`; those that reach more than a few pages are read in whole. */
    const kinds: Record<string, { whole?: true; make: (me: string) => Raw }> = {
      rename: { make: () => rename(pick([...pages, ...rowIds]), `t${next(99)}`) },
      order: { make: () => ({ op: "PATCH", table: "page", id: pick(pages), data: { sort_key: `k${next(99)}`, icon: "x" } }) },
      guestRename: { make: (me) => ({ op: "PATCH", table: "guest_page", id: `${pick([me, me, "u_gina"])}:${pick(pages)}`, data: { title: `g${next(99)}` } }) },
      page: { make: () => page(next(8) === 0 ? pick(pages) : fresh("n", pages), { parent_id: pick([null, ...pages]), scope: pick(["workspace", "workspace", "private"]) }) },
      guestPage: { make: (me) => ({ op: "PUT", table: "guest_page", id: `${me}:${fresh("n", pages)}`, data: { workspace_id: WS, parent_id: pick(pages), sort_key: "g" } }) },
      database: { make: () => page(fresh("d", databases), { parent_id: pick([null, "a", "b1", "m"]), kind: "database", scope: pick(["workspace", "workspace", "private"]) }) },
      row: { make: () => row(fresh("r", rowIds), pick(databases)) },
      cells: { make: () => cells(pick(rowIds), { [NAME]: pick(["one", "two", 5]) }) },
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
      edge: { make: () => joins(fresh("e", edges), pick(rowIds), pick(rowIds)) },
      edgeGone: { make: () => ({ op: "DELETE", table: "relation_edge", id: pick(edges) }) },
      thread: { make: () => thread(fresh("t", threads), pick(pages)) },
      resolve: { make: () => ({ op: "PATCH", table: "comment_thread", id: pick(threads), data: { resolved_at: pick([null, "2026-12-29T12:00:00Z"]) } }) },
      threadGone: { make: () => ({ op: "DELETE", table: "comment_thread", id: pick(threads) }) },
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
      move: { whole: true, make: () => ({ op: "PATCH", table: "page", id: pick(pages), data: { parent_id: pick([null, ...pages]) } }) },
      trash: { whole: true, make: () => ({ op: "PATCH", table: "page", id: pick(["c", "a3", "b2", "x3", "y3"]), data: { trashed_at: next(3) === 0 ? "x" : null } }) },
      share: { whole: true, make: () => share(pick(["u_gina", "u_gus"]), pick(pages), pick(["view", "comment", "edit"])) },
      unshare: { whole: true, make: () => ({ op: "DELETE", table: "page_share", id: `${pick(["u_gina", "u_gus"])}:${pick(pages)}` }) },
      section: { whole: true, make: () => ({ op: "PATCH", table: "page", id: pick(pages), data: { scope: pick(["workspace", "private"]) } }) },
      gone: { whole: true, make: () => ({ op: "DELETE", table: "page", id: pick(["x3", "y3", "nowhere"]) }) },
      property: { whole: true, make: () => property(`p_${++made}`.padEnd(24, "_"), pick(databases), { type: "number", format: "plain" }) },
      formula: { whole: true, make: () => ({ op: "PATCH", table: "formula_definition", id: NAME, data: { source: "1" } }) },
      role: { whole: true, make: () => ({ op: "PATCH", table: "workspace_member", id: `u_gina:${WS}`, data: { role: pick(["guest", "guest", "member"]) } }) },
    };
    const partly = Object.keys(kinds).filter((k) => kinds[k]!.whole !== true);
    const seen = new Map<string, Set<string>>(Object.keys(kinds).map((k) => [k, new Set()]));
    const reads = { part: 0, all: 0 };
    for (let i = 0; i < 700; i++) {
      const me = pick(["u_owner", "u_owner", "u_admin", "u_mem", "u_mem", "u_gina", "u_gus"]);
      const from = next(3) === 0 ? Object.keys(kinds) : partly;
      // The first uploads take each kind in turn, so that none is left to chance.
      const chosen = [...(i < 2 * from.length ? [from[i % from.length]!] : []), ...Array.from({ length: next(5) }, () => pick(from)), pick(from)];
      const { results, read } = await send(me, chosen.map((k) => kinds[k]!.make(me)));
      const whole = chosen.some((k) => kinds[k]!.whole === true);
      expect(read, chosen.join()).toBe(whole ? "all" : "part");
      reads[whole ? "all" : "part"]++;
      if (!whole) results.forEach((r, at) => seen.get(chosen[at]!)!.add(r.status));
      else chosen.forEach((k) => kinds[k]!.whole === true && seen.get(k)!.add("sent"));
      if (i % 50 === 49) await same();
    }
    await same();
    expect(warned).not.toHaveBeenCalled();
    expect(Math.min(reads.part, reads.all)).toBeGreaterThan(80);
    // Each kind was both done and refused, but for the two nobody is refused.
    const lacking = partly.filter((k) => !seen.get(k)!.has("applied") || (![...seen.get(k)!].some((s) => s.startsWith("rejected")) && !["starGone", "starMove"].includes(k)));
    expect(lacking.map((k) => [k, ...seen.get(k)!])).toEqual([]);
    for (const k of Object.keys(kinds)) expect(seen.get(k)!.size, k).toBeGreaterThan(0);
  }, 120_000);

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
      const { world } = await loadPart(client, [WS], { pages: ["far", "a", "nowhere"], rows: new Map([["comment", ["c_far"]]]), databases: [] });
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
    for (const db of both) await db.pool.query("DELETE FROM app.page WHERE id = 'full'");
    await same();
  }, 60_000);

  it("decides an upload that names no page without reading any", async () => {
    expect(await send("u_owner", [{ op: "PATCH", table: "workspace", id: WS, data: { name: "Named" } }])).toMatchObject({ read: "part", results: [{ status: "applied" }] });
    await same();
  });

  it("decides one upload over two workspaces, and doesn't let a page of one go under a page of the other", async () => {
    const { read, results } = await send("u_mem", [rename("far", "Both"), page("both1"), page("both2", { workspace_id: OTHER, parent_id: "far" }), page("both3", { parent_id: "far" }), page("both4", { workspace_id: OTHER, parent_id: "both1" })]);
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

  it("reads everything when whoever calls asks about the pages first", async () => {
    let asked = 0;
    const upload = parseUpload({ installId: "i_first", ops: [raw(rename("a", "First"))] });
    const { read } = await applyUpload(little.pool, "u_owner", upload, { now: NOW, first: (view) => void (asked += view.children("a").length) });
    expect([read, asked > 0]).toEqual(["all", true]);
    await applyUpload(whole.pool, "u_owner", upload, { now: NOW });
    await same();
  });
});
