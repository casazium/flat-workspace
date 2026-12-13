import { describe, expect, it } from "vitest";
import { queueDb } from "./queue-testing.ts";
import { favoriteWrites } from "./favorites.ts";
import { sqliteRows, type FakeRows } from "./testing.ts";

/** The reader's favorites on the device (M1b PR 1): what is listed, in what order, and what each change queues. */

function setup(...ids: string[]) {
  const rows = sqliteRows();
  for (const id of ids) page(rows, id);
  return rows;
}
const page = (rows: FakeRows, id: string, over: Record<string, string | null> = {}) =>
  rows.put("page", { id, workspace_id: "w_1", parent_id: null, scope: "workspace", kind: "page", title: `T ${id}`, icon: null, trashed_at: null, ...over });
const star = (rows: FakeRows, id: string, key: string, workspace = "w_1") => rows.put("favorite", { id: `u:${id}`, workspace_id: workspace, page_id: id, sort_key: key });
const listed = async (rows: FakeRows) => (await rows.favorites("w_1")).map((f) => f.id).join(" ");
const [UP, DOWN] = [-1, 1] as const;
const move = (rows: FakeRows, id: string, by: -1 | 1) => rows.favoriteWrites.move("u", "w_1", id, by);

describe("positive", () => {
  it("lists a workspace's starred pages in order, with their titles, icons and kinds", async () => {
    const rows = setup("a", "b");
    page(rows, "d", { kind: "database", icon: "📚" });
    page(rows, "r", { kind: "row", parent_id: "d" });
    page(rows, "far", { workspace_id: "w_2" });
    [["b", "a1"], ["a", "a3"], ["d", "a2"], ["r", "a4"]].forEach(([id, key]) => star(rows, id!, key!));
    star(rows, "far", "a0", "w_2");
    expect(await rows.favorites("w_1")).toEqual([
      { id: "b", title: "T b", icon: null },
      { id: "d", title: "T d", icon: "📚", kind: "database" },
      { id: "a", title: "T a", icon: null },
      { id: "r", title: "T r", icon: null, kind: "row" },
    ]);
  });

  it("adds at the end, moves up and down, and removes, one change queued for each", async () => {
    const rows = setup("a", "b", "c");
    for (const id of ["a", "b", "c"]) await rows.favoriteWrites.add("u", "w_1", id);
    expect(await listed(rows)).toBe("a b c");
    await move(rows, "c", UP);
    expect(await listed(rows)).toBe("a c b");
    await move(rows, "a", DOWN);
    expect(await listed(rows)).toBe("c a b");
    await move(rows, "a", DOWN);
    expect(await listed(rows)).toBe("c b a");
    await rows.favoriteWrites.remove("u", "b");
    expect(await listed(rows)).toBe("c a");
    expect(rows.queue).toEqual([
      ...["a", "b", "c"].map((id) => ({ op: "PUT", table: "favorite", id: `u:${id}` })),
      ...["c", "a", "a"].map((id) => ({ op: "PATCH", table: "favorite", id: `u:${id}` })),
      { op: "DELETE", table: "favorite", id: "u:b" },
    ]);
  });

  it("lists a guest's from their own rows of the pages, and from a shared database's rows", async () => {
    const rows = sqliteRows();
    for (const [id, kind] of [["g", "page"], ["db", "database"]]) rows.put("guest_page", { id: `u:${id}`, user_id: "u", page_id: id!, workspace_id: "w_1", title: `G ${id}`, kind: kind!, parent_id: null, trashed_at: null });
    page(rows, "row", { kind: "row", parent_id: "db" });
    for (const id of ["g", "db", "row"]) star(rows, id, `a_${id}`);
    expect((await rows.favorites("w_1")).map((f) => [f.title, f.kind])).toEqual([["G db", "database"], ["G g", undefined], ["T row", "row"]]);
    // While a role changes, a page can be here both ways for a moment: it's listed once.
    page(rows, "g");
    expect((await rows.favorites("w_1")).map((f) => f.title)).toEqual(["G db", "T g", "T row"]);
    rows.put("guest_page", { id: "u:db", user_id: "u", page_id: "db", workspace_id: "w_1", title: "G db", kind: "database", parent_id: null, trashed_at: "2026-12-12" });
    expect(await listed(rows)).toBe("g");
  });

  it("queues on PowerSync exactly what the server takes", async () => {
    const { db, close } = await queueDb();
    try {
      let n = 0;
      const writes = favoriteWrites({ writeTransaction: (work) => db.writeTransaction(work) }, { now: () => 5, newId: (p) => `${p}_${++n}` });
      for (const id of ["a", "b"]) await db.execute("INSERT INTO page (id, workspace_id, title, _metadata) VALUES (?, 'w_1', ?, '{}')", [id, id]);
      await writes.add("u", "w_1", "a");
      await writes.add("u", "w_1", "b");
      await writes.move("u", "w_1", "b", -1);
      await writes.remove("u", "a");
      const queue = (await db.getAll<{ data: string }>("SELECT data FROM ps_crud WHERE json_extract(data, '$.type') = 'favorite' ORDER BY id")).map((r) => JSON.parse(r.data) as Record<string, unknown>);
      expect(queue.map((q) => [q["op"], q["type"], q["id"], q["data"], (JSON.parse(String(q["metadata"])) as { opId: string }).opId])).toEqual([
        ["PUT", "favorite", "u:a", { workspace_id: "w_1", page_id: "a", sort_key: "a0000" }, "o_1"],
        ["PUT", "favorite", "u:b", { workspace_id: "w_1", page_id: "b", sort_key: "a0001" }, "o_2"],
        ["PATCH", "favorite", "u:b", { sort_key: expect.stringMatching(/^[0-9A-Z]/) }, "o_3"],
        ["DELETE", "favorite", "u:a", undefined, "o_4"],
      ]);
    } finally {
      await close();
    }
  });
});

describe("negative", () => {
  it("doesn't list a page in the trash, under one that is, or not on the device, and lists it again when it's back", async () => {
    const rows = setup("a", "up", "gone");
    page(rows, "mid", { parent_id: "up" });
    page(rows, "low", { parent_id: "mid" });
    for (const [i, id] of ["a", "low", "gone", "absent"].entries()) star(rows, id, `a${i}`);
    page(rows, "up", { trashed_at: "2026-12-12" });
    page(rows, "gone", { trashed_at: "2026-12-12" });
    expect(await listed(rows)).toBe("a");
    page(rows, "up");
    expect(await listed(rows)).toBe("a low");
    page(rows, "absent");
    expect(await listed(rows)).toBe("a low absent");
  });

  it("queues nothing for a page starred already, a star that isn't there, or a move that goes nowhere", async () => {
    const rows = setup("a", "b");
    for (const id of ["a", "b"]) star(rows, id, `${id}1`);
    await rows.favoriteWrites.add("u", "w_1", "a");
    await rows.favoriteWrites.remove("u", "nope");
    await move(rows, "nope", UP);
    await move(rows, "a", UP);
    await move(rows, "b", DOWN);
    expect(rows.queue).toEqual([]);
    expect(await listed(rows)).toBe("a b");
  });
});

describe("edge cases", () => {
  it("makes room when two have one key, by writing the keys again, hidden favorites keeping their places", async () => {
    const rows = setup("a", "b", "c");
    page(rows, "h", { trashed_at: "2026-12-12" });
    for (const id of ["a", "b", "h"]) star(rows, id, "a0000");
    star(rows, "c", "a0001");
    expect(await listed(rows)).toBe("a b c");
    // Past the one above it that is listed, not only past the hidden one.
    await move(rows, "c", UP);
    expect(await listed(rows)).toBe("a c b");
    page(rows, "h");
    expect(await listed(rows)).toBe("a c b h");
    for (let i = 0; i < 3; i++) await move(rows, "h", UP);
    expect(await listed(rows)).toBe("h a c b");
  });

  it("moves as many places as it's asked to, all at once", async () => {
    const rows = setup("a", "b", "c", "d");
    for (const id of ["a", "b", "c", "d"]) await rows.favoriteWrites.add("u", "w_1", id);
    await Promise.all([move(rows, "d", UP), move(rows, "d", UP), move(rows, "d", UP), move(rows, "d", UP)]);
    expect(await listed(rows)).toBe("d a b c");
  });

  it("keeps an order after many moves into the same place", async () => {
    const rows = setup("a", "b", "c");
    for (const id of ["a", "b", "c"]) await rows.favoriteWrites.add("u", "w_1", id);
    // Always between the first and the second: the keys grow until there is no room, and then start again.
    for (let i = 0, order = ["a", "b", "c"]; i < 500; i++) {
      await move(rows, order[2]!, UP);
      order = [order[0]!, order[2]!, order[1]!];
      if (i % 50 === 0 || i === 499) expect(await listed(rows)).toBe(order.join(" "));
    }
    const keys = (await rows.db.prepare("SELECT max(length(sort_key)) AS n FROM favorite").get()) as { n: number };
    expect(keys.n).toBeLessThanOrEqual(200);
  });

  it("ends for pages that are each other's parents", async () => {
    const rows = sqliteRows();
    page(rows, "x", { parent_id: "y" });
    page(rows, "y", { parent_id: "x" });
    star(rows, "x", "a");
    expect(await listed(rows)).toBe("x");
    expect(await sqliteRows().favorites("w_1")).toEqual([]);
  });
});
