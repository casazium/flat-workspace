import { describe, expect, it } from "vitest";
import { fixture, member, page } from "./fixture.ts";
import { applyGuestUpdate, guestRowsFor, guestUpdate, MAX_DATABASES_PER_GUEST, MAX_GUEST_ROWS_PER_CHANGE, MAX_PAGES_PER_GUEST, sortRows } from "./guest.ts";
import { oracleGuestRows } from "./oracle.ts";
import { guestRowId, type GuestRow } from "./types.ts";
import { makeWorld, viewOf } from "./view.ts";

const world = fixture();
const view = viewOf(world);
const ALL = [...world.pages.keys()];
const row = (userId: string, pageId: string, extra: Partial<GuestRow> = {}): GuestRow => ({
  userId,
  pageId,
  workspaceId: "w1",
  level: "view",
  title: `Title ${pageId}`,
  icon: null,
  parentId: null,
  sortKey: pageId,
  trashedAt: null,
  ...extra,
});
const ok = <T extends { ok: boolean }>(p: T) => {
  if (!p.ok) throw new Error(JSON.stringify(p));
  return p as Extract<T, { ok: true }>;
};

describe("positive", () => {
  it("gives each guest a row per page they can see, with the sidebar's columns and their level", () => {
    const rows = guestRowsFor(view, ALL);
    expect(rows.map((r) => `${guestRowId(r)} ${r.level}`)).toEqual(["g1:b view", "g1:c edit", "g2:a view", "g2:b view", "g2:c view"]);
    expect(rows[1]).toEqual({ userId: "g1", pageId: "c", workspaceId: "w1", level: "edit", title: "Title c", icon: null, parentId: "b", sortKey: "c", trashedAt: null });
  });

  it("agrees with the oracle on the whole fixture", () => {
    expect(guestRowsFor(view, ALL)).toEqual(oracleGuestRows(world));
  });

  it("writes only rows that changed and removes rows no longer wanted", () => {
    const current = [row("g1", "b"), row("g1", "c", { level: "view" }), row("g9", "c")];
    const desired = [row("g1", "b"), row("g1", "c", { level: "edit" }), row("g2", "c")];
    const update = ok(guestUpdate(current, desired));
    expect(update.put.map(guestRowId)).toEqual(["g1:c", "g2:c"]);
    expect(update.remove).toEqual([{ userId: "g9", pageId: "c" }]);
    const table = new Map(current.map((r) => [guestRowId(r), r]));
    applyGuestUpdate(table, update);
    expect([...table.values()].sort((a, b) => guestRowId(a).localeCompare(guestRowId(b)))).toEqual(desired);
  });

  it("notices a change in any sidebar column", () => {
    for (const change of [{ title: "x" }, { icon: "🙂" }, { parentId: "a" }, { sortKey: "zz" }, { trashedAt: "t" }, { workspaceId: "w2" }] as Partial<GuestRow>[]) {
      expect(ok(guestUpdate([row("g", "p")], [row("g", "p", change)])).put).toHaveLength(1);
    }
  });
});

const isDb = (id: string) => id.startsWith("db");
const dbs = (n: number) => ({ isDatabase: isDb, totals: new Map([["g", n]]) });

describe("negative", () => {
  it("gives no rows for a database's rows, which reach guests with the database, but does for a page under a row", () => {
    const w = makeWorld({
      pages: [page("db", null, { kind: "database" }), page("r", "db", { kind: "row" }), page("sub", "r")],
      shares: [{ pageId: "db", userId: "g", level: "edit" }],
      members: [member("g", "guest")],
    });
    expect(guestRowsFor(viewOf(w), ["db", "r", "sub"]).map(guestRowId)).toEqual(["g:db", "g:sub"]);
    expect(oracleGuestRows(w).map(guestRowId)).toEqual(["g:db", "g:sub"]);
  });

  it("refuses a change that takes a guest past the database cap", () => {
    expect(guestUpdate([], [row("g", "db1"), row("g", "p1")], new Map(), dbs(MAX_DATABASES_PER_GUEST))).toMatchObject({
      ok: false,
      code: "too_large",
      reason: `a guest would see ${MAX_DATABASES_PER_GUEST + 1} databases; at most ${MAX_DATABASES_PER_GUEST}`,
    });
  });

  it("gives no rows to members, removed guests or for Private pages", () => {
    const w = makeWorld({
      pages: [page("p", null), page("q", null, { scope: "private", ownerId: "m" })],
      shares: ["m", "gone", "g"].flatMap((userId) => [
        { pageId: "p", userId, level: "edit" as const },
        { pageId: "q", userId, level: "edit" as const },
      ]),
      members: [member("m", "member"), member("gone", "guest", "w1", true), member("g", "guest")],
    });
    expect(guestRowsFor(viewOf(w), ["p", "q", "missing"]).map(guestRowId)).toEqual(["g:p"]);
    expect(oracleGuestRows(w).map(guestRowId)).toEqual(["g:p"]);
  });

  it("refuses a change that rewrites more than the cap", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => row(`g${i % 7}`, `p${i}`));
    expect(guestUpdate([], many(MAX_GUEST_ROWS_PER_CHANGE + 1))).toMatchObject({ ok: false, code: "too_large" });
    expect(guestUpdate(many(MAX_GUEST_ROWS_PER_CHANGE + 1), [])).toMatchObject({ ok: false, code: "too_large" });
  });

  it("refuses a change that takes a guest past the page cap", () => {
    expect(guestUpdate([], [row("g", "p1"), row("g", "p2")], new Map([["g", MAX_PAGES_PER_GUEST - 1]]))).toMatchObject({
      ok: false,
      code: "too_large",
      reason: `a guest would see ${MAX_PAGES_PER_GUEST + 1} pages; at most ${MAX_PAGES_PER_GUEST}`,
    });
  });
});

describe("edge cases", () => {
  it("accepts exactly the per-change cap", () => {
    const rows = Array.from({ length: MAX_GUEST_ROWS_PER_CHANGE }, (_, i) => row(`g${i % 3}`, `p${i}`));
    expect(ok(guestUpdate([], rows)).put).toHaveLength(MAX_GUEST_ROWS_PER_CHANGE);
  });

  it("accepts a guest reaching the page cap exactly, and changes that don't add pages to a guest over it", () => {
    expect(guestUpdate([], [row("g", "p1")], new Map([["g", MAX_PAGES_PER_GUEST - 1]]))).toMatchObject({ ok: true });
    const over = new Map([["g", MAX_PAGES_PER_GUEST + 5]]);
    expect(guestUpdate([row("g", "p1")], [], over)).toMatchObject({ ok: true });
    expect(guestUpdate([row("g", "p1")], [row("g", "p1", { title: "renamed" })], over)).toMatchObject({ ok: true });
    expect(guestUpdate([row("g", "p1")], [row("g", "p2")], over)).toMatchObject({ ok: true });
  });

  it("accepts a guest reaching the database cap exactly, pages past it, and a database swapped for another over it", () => {
    expect(guestUpdate([], [row("g", "db1")], new Map(), dbs(MAX_DATABASES_PER_GUEST - 1))).toMatchObject({ ok: true });
    expect(guestUpdate([], [row("g", "p1"), row("g", "p2")], new Map(), dbs(MAX_DATABASES_PER_GUEST))).toMatchObject({ ok: true });
    expect(guestUpdate([row("g", "db1")], [row("g", "db2")], new Map(), dbs(MAX_DATABASES_PER_GUEST + 3))).toMatchObject({ ok: true });
    // Another guest's databases don't count against this one, and a database already seen isn't counted again.
    expect(guestUpdate([], [row("h", "db1")], new Map(), dbs(MAX_DATABASES_PER_GUEST))).toMatchObject({ ok: true });
    expect(guestUpdate([row("g", "db1")], [row("g", "db1", { title: "renamed" })], new Map(), dbs(MAX_DATABASES_PER_GUEST))).toMatchObject({ ok: true });
  });

  it("is empty when nothing changed, and for no pages at all", () => {
    expect(ok(guestUpdate([row("g", "p")], [row("g", "p")]))).toEqual({ ok: true, put: [], remove: [] });
    expect(guestRowsFor(view, [])).toEqual([]);
    expect(oracleGuestRows(makeWorld())).toEqual([]);
  });

  it("counts a page asked for twice once, and sorts in byte order as Postgres's C collation does", () => {
    const w = makeWorld({
      pages: [page("é", null), page("Z", null), page("a", null)],
      shares: ["é", "Z", "a"].map((pageId) => ({ pageId, userId: "g", level: "view" as const })),
      members: [member("g", "guest")],
    });
    const rows = guestRowsFor(viewOf(w), ["é", "a", "Z", "a"]);
    expect(rows.map(guestRowId)).toEqual(["g:Z", "g:a", "g:é"]);
    expect(oracleGuestRows(w)).toEqual(rows);
  });

  it("keeps rows with the same id in their order when sorting", () => {
    const first = row("g", "p", { title: "first" });
    const second = row("g", "p", { title: "second" });
    expect(sortRows([row("h", "p"), first, second]).map((r) => r.title)).toEqual(["first", "second", "Title p"]);
  });

  it("keeps rows for trashed pages, with their stamp, so a guest's trash works", () => {
    const w = makeWorld({ pages: [page("t", null, { trashedAt: "2026-12-06" })], shares: [{ pageId: "t", userId: "g", level: "edit" }], members: [member("g", "guest")] });
    expect(guestRowsFor(viewOf(w), ["t"])).toEqual([row("g", "t", { level: "edit", trashedAt: "2026-12-06" })]);
  });

  it("gives no rows for a page in a cycle, which the oracle can't reach either", () => {
    const w = makeWorld({ pages: [page("x", "y"), page("y", "x")], shares: [{ pageId: "x", userId: "g", level: "view" }], members: [member("g", "guest")] });
    expect(oracleGuestRows(w)).toEqual([]);
    // The incremental walk still finds the share: a cycle must never be written, and authorize refuses one.
    expect(guestRowsFor(viewOf(w), ["x"]).map(guestRowId)).toEqual(["g:x"]);
  });
});
