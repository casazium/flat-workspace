import { bodyAccess, makeWorld, oracleGuestRows, viewOf, type Level, type Member, type Page, type Role, type Share } from "@workspace/access";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { READABLE_PAGES_SQL, readablePages } from "./access.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * READABLE_PAGES_SQL (M1b PR 2): `bodyAccess` written for a whole workspace at once, which search checks access with in
 * the same statement as it matches. Held equal to packages/access over random workspaces: trees of pages, databases and
 * their rows, Private sections, the trash, shares, and members of every role, some removed.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const USERS = ["u1", "u2", "u3", "u4", "u5"] as const;

beforeAll(async () => {
  db = await testDatabase();
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  for (const u of USERS) await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.page");
  await q("DELETE FROM app.workspace_member");
});

type Spec = { parent: number; kind: "page" | "database" | "row"; owner: number; trashed: boolean };

const page = (id: string, extra: Partial<Page> = {}): Page => ({
  id,
  workspaceId: "w1",
  scope: "workspace",
  ownerId: null,
  createdBy: null,
  parentId: null,
  title: id,
  icon: null,
  sortKey: "a",
  trashedAt: null,
  kind: "page",
  ...extra,
});

/**
 * A workspace from random choices. Each page's parent is an earlier page or none; a row's parent must be a database, so
 * a row with any other parent is a page. A top page is Private to its `owner` when it names one, and the pages under
 * it are too; the trash takes a page with everything under it.
 */
function build(specs: readonly Spec[], roles: readonly (Role | "none" | "removed")[], shares: readonly { page: number; user: number; level: Level }[]) {
  const pages: Page[] = [];
  for (const [i, s] of specs.entries()) {
    const parent = s.parent < i ? pages[s.parent] : undefined;
    const kind = s.kind === "row" && parent?.kind !== "database" ? "page" : s.kind;
    const owner = parent === undefined ? (s.owner < USERS.length ? USERS[s.owner]! : null) : parent.ownerId;
    const trashedAt = s.trashed || parent?.trashedAt != null ? "2026-12-01T00:00:00.000Z" : null;
    pages.push(page(`p${i}`, { kind, parentId: parent?.id ?? null, scope: owner === null ? "workspace" : "private", ownerId: owner, trashedAt }));
  }
  // One page in another workspace, which nobody's answer for w1 may include.
  pages.push(page("far", { workspaceId: "w2" }));
  const members: Member[] = [];
  roles.forEach((r, i) => {
    if (r !== "none") members.push({ workspaceId: "w1", userId: USERS[i]!, role: r === "removed" ? "member" : r, removed: r === "removed" });
  });
  members.push({ workspaceId: "w2", userId: "u1", role: "owner", removed: false });
  const shared: Share[] = [];
  const seen = new Set<string>();
  for (const s of shares) {
    const p = pages[s.page % (pages.length - 1)]!;
    // A row isn't shared on its own: the access rules refuse it (packages/access changes.ts).
    if (p.kind === "row") continue;
    const key = `${p.id}:${USERS[s.user]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    shared.push({ pageId: p.id, userId: USERS[s.user]!, level: s.level });
  }
  return makeWorld({ pages, members, shares: shared });
}

async function store(world: ReturnType<typeof build>): Promise<void> {
  for (const p of world.pages.values()) {
    await q("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, scope, owner_id, kind, trashed_at, title) VALUES ($1, $2, $3, 'a', $4, $5, $6, $7, $8)", [
      p.id,
      p.workspaceId,
      p.parentId,
      p.scope,
      p.ownerId,
      p.kind ?? "page",
      p.trashedAt,
      p.title,
    ]);
  }
  for (const m of world.members) await q("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, $3, $4)", [m.workspaceId, m.userId, m.role, m.removed ? new Date() : null]);
  for (const s of world.shares) await q("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, $3)", [s.pageId, s.userId, s.level]);
  for (const g of oracleGuestRows(world)) {
    await q("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, parent_id, sort_key, trashed_at) VALUES ($1 || ':' || $2, $1, $2, $3, $4, $5, $6, $7, $8)", [
      g.userId,
      g.pageId,
      g.workspaceId,
      g.level,
      g.title,
      g.parentId,
      g.sortKey,
      g.trashedAt,
    ]);
  }
}

const expected = (world: ReturnType<typeof build>, user: string) => {
  const view = viewOf(world);
  return [...world.pages.values()].filter((p) => p.workspaceId === "w1" && bodyAccess(view, user, p.id) !== "none").map((p) => p.id).sort();
};

const role = fc.constantFrom<Role | "none" | "removed">("owner", "admin", "member", "guest", "guest", "none", "removed");
const spec = fc.record({ parent: fc.nat({ max: 12 }), kind: fc.constantFrom<Spec["kind"]>("page", "database", "row", "row"), owner: fc.nat({ max: 12 }), trashed: fc.boolean() });

describe("positive", () => {
  it("equals bodyAccess for every person, over random workspaces", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(spec, { minLength: 1, maxLength: 12 }),
        fc.array(role, { minLength: USERS.length, maxLength: USERS.length }),
        fc.array(fc.record({ page: fc.nat(), user: fc.nat({ max: USERS.length - 1 }), level: fc.constantFrom<Level>("view", "comment", "edit") }), { maxLength: 8 }),
        async (specs, roles, shares) => {
          await q("DELETE FROM app.page");
          await q("DELETE FROM app.workspace_member");
          const world = build(specs, roles, shares);
          await store(world);
          for (const user of [...USERS, "stranger"]) expect(await readablePages(db.pool, "w1", user), user).toEqual(expected(world, user));
        },
      ),
      { numRuns: 120 },
    );
  }, 240_000);

  it("finds a member's workspace pages and own Private pages, and a guest's shared ones with a shared database's rows", async () => {
    const world = build(
      [
        { parent: 99, kind: "page", owner: 99, trashed: false },
        { parent: 99, kind: "database", owner: 99, trashed: false },
        { parent: 1, kind: "row", owner: 99, trashed: false },
        { parent: 99, kind: "page", owner: 1, trashed: false },
      ],
      ["owner", "member", "guest", "none", "none"],
      [{ page: 1, user: 2, level: "view" }],
    );
    await store(world);
    expect(await readablePages(db.pool, "w1", "u1")).toEqual(["p0", "p1", "p2"]);
    expect(await readablePages(db.pool, "w1", "u2")).toEqual(["p0", "p1", "p2", "p3"]);
    expect(await readablePages(db.pool, "w1", "u3")).toEqual(["p1", "p2"]);
  });
});

describe("negative", () => {
  it("finds nothing for a stranger, a removed member, or another workspace's member", async () => {
    await store(build([{ parent: 99, kind: "page", owner: 99, trashed: false }], ["owner", "removed", "none", "none", "none"], []));
    expect(await readablePages(db.pool, "w1", "u2")).toEqual([]);
    expect(await readablePages(db.pool, "w1", "nobody")).toEqual([]);
    expect(await readablePages(db.pool, "w2", "u2")).toEqual([]);
  });

  it("finds no page in the trash, and none of another member's Private pages, whatever their role", async () => {
    await store(
      build(
        [
          { parent: 99, kind: "page", owner: 99, trashed: true },
          { parent: 0, kind: "page", owner: 99, trashed: false },
          { parent: 99, kind: "page", owner: 2, trashed: false },
        ],
        ["owner", "admin", "member", "none", "none"],
        [],
      ),
    );
    expect(await readablePages(db.pool, "w1", "u1")).toEqual([]);
    expect(await readablePages(db.pool, "w1", "u3")).toEqual(["p2"]);
  });
});

describe("edge cases", () => {
  it("follows a guest to a database's rows but not to a row's parent, and to pages under a row", async () => {
    const world = build(
      [
        { parent: 99, kind: "database", owner: 99, trashed: false },
        { parent: 0, kind: "row", owner: 99, trashed: false },
        { parent: 1, kind: "page", owner: 99, trashed: false },
        { parent: 0, kind: "row", owner: 99, trashed: true },
      ],
      ["owner", "guest", "none", "none", "none"],
      [{ page: 2, user: 1, level: "view" }],
    );
    await store(world);
    expect(await readablePages(db.pool, "w1", "u2")).toEqual(expected(world, "u2"));
    expect(await readablePages(db.pool, "w1", "u2")).toEqual(["p2"]);
  });

  it("is a WITH item that keeps the workspace and person as its first two parameters", async () => {
    await store(build([{ parent: 99, kind: "page", owner: 99, trashed: false }], ["owner", "none", "none", "none", "none"], []));
    const { rows } = await q(`WITH readable AS MATERIALIZED (${READABLE_PAGES_SQL}) SELECT count(*)::int AS n FROM readable WHERE id <> $3`, ["w1", "u1", "nope"]);
    expect(rows[0].n).toBe(1);
  });
});
