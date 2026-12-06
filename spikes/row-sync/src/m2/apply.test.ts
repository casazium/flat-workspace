import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "../db.ts";
import { applyUpload, MAX_AGE_MS, MAX_SKEW_MS } from "./apply.ts";
import { actualGuestPages, setShare } from "./guest.ts";
import { oracleGuestPages } from "./oracle.ts";
import { hashOp, type OpKind, type PageOp, type Upload } from "./ops.ts";
import { addMember, changeRole, insertTree, resetPages, share, underLock } from "./world.ts";

// Against Postgres (`docker compose up -d --wait` in spikes/row-sync). No PowerSync needed.
let db: pg.Client;
let pool: pg.Pool;
const NOW = Date.UTC(2026, 11, 6, 12);
let n = 0;

function op(kind: OpKind, id: string, data: Record<string, unknown> = {}, extra: Partial<PageOp> = {}): PageOp {
  const base = { op: kind, table: "page" as const, id, data };
  return { ...base, opId: `op-${++n}`, createdAt: NOW, hash: hashOp(base), ...extra };
}
const upload = (...ops: PageOp[]): Upload => ({ installId: "install-1", ops });
const apply = (user: string, u: Upload, now = NOW) => applyUpload(pool, user, u, { now });
const statuses = async (user: string, ...ops: PageOp[]) => (await apply(user, upload(...ops))).map((r) => r.status);
const title = async (id: string) => (await db.query<{ title: string }>("SELECT title FROM page WHERE id = $1", [id])).rows[0]?.title;
const parent = async (id: string) => (await db.query<{ parent_id: string | null }>("SELECT parent_id FROM page WHERE id = $1", [id])).rows[0]?.parent_id;
/** guest_page must equal the rule computed independently in TypeScript (oracle.ts). */
const consistent = async () => expect(await actualGuestPages(db, "ws-a")).toEqual(await oracleGuestPages(db, "ws-a"));
const levels = async (user: string) => (await actualGuestPages(db, "ws-a")).filter((r) => r.user_id === user).map((r) => `${r.page_id}=${r.level}`);

beforeAll(async () => {
  db = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 6 });
  await seed(db, { rowsA: 0, rowsB: 0 });
});
afterAll(async () => {
  await pool.end();
  await db.end();
});
beforeEach(async () => {
  await resetPages(db);
  await addMember(db, "ws-a", "gina", "guest");
  await addMember(db, "ws-a", "gus", "guest");
  // ws-a: a (a-0 … a-9, fanout 3) and b (b-0 … b-4). gina may edit a; gus may view b.
  await insertTree(db, { workspaceId: "ws-a", prefix: "a", count: 10, fanout: 3 });
  await insertTree(db, { workspaceId: "ws-a", prefix: "b", count: 5 });
  await insertTree(db, { workspaceId: "ws-b", prefix: "x", count: 3 });
  await share(pool, "ws-a", "a-0", "gina", "edit");
  await share(pool, "ws-a", "b-0", "gus", "view");
});

describe("positive", () => {
  it("applies creates, renames, moves, trash and restore, one result per operation", async () => {
    const ops = [
      op("PUT", "n-1", { workspace_id: "ws-a", parent_id: "b-0", title: "New", sort_key: "z" }),
      op("PATCH", "a-1", { title: "Renamed" }),
      op("PATCH", "a-2", { parent_id: "b-1" }),
      op("PATCH", "a-3", { trashed_at: "2026-12-06T00:00:00Z" }),
      op("PATCH", "a-3", { trashed_at: null }),
    ];
    const results = await apply("bob", upload(...ops));
    expect(results).toEqual(ops.map((o) => ({ opId: o.opId, status: "applied" })));
    expect(await title("a-1")).toBe("Renamed");
    expect(await parent("a-2")).toBe("b-1");
    await consistent();
  });

  it("returns the original result for a retried operation and doesn't apply it twice", async () => {
    const create = op("PUT", "n-1", { workspace_id: "ws-a", title: "Once", sort_key: "a" });
    expect(await statuses("alice", create)).toEqual(["applied"]);
    await db.query("UPDATE page SET title = 'Changed since' WHERE id = 'n-1'");
    expect(await apply("alice", upload(create))).toEqual([{ opId: create.opId, status: "duplicate", originalStatus: "applied" }]);
    expect(await title("n-1")).toBe("Changed since");
  });

  it("serializes the same opId sent twice at once (two tabs): one applies, the other is a duplicate", async () => {
    const rename = op("PATCH", "a-1", { title: "Both tabs" });
    const results = await Promise.all([apply("alice", upload(rename)), apply("alice", upload(rename))]);
    expect(results.map((r) => r[0]!.status).sort()).toEqual(["applied", "duplicate"]);
    const { rows } = await db.query("SELECT status FROM write_ledger WHERE op_id = $1", [rename.opId]);
    expect(rows).toEqual([{ status: "applied" }]);
  });

  it("keeps guest_page equal to the from-scratch computation as pages move in and out of shares", async () => {
    // Into gina's share, out of it, under gus's, and a subtree rename.
    await apply("alice", upload(op("PATCH", "b-1", { parent_id: "a-0" }), op("PATCH", "a-2", { parent_id: "b-0" }), op("PATCH", "a-4", { title: "Renamed" })));
    await consistent();
    const gina = await actualGuestPages(db, "ws-a").then((rows) => rows.filter((r) => r.user_id === "gina").map((r) => r.page_id));
    expect(gina).toContain("b-1");
    expect(gina).not.toContain("a-2");
    expect(gina).not.toContain("a-7"); // a-7's parent is a-2
  });

  it("lets a guest edit, create under and move within their edit share", async () => {
    expect(await statuses("gina", op("PATCH", "a-1", { title: "By a guest" }), op("PUT", "g-1", { workspace_id: "ws-a", parent_id: "a-1", sort_key: "a" }), op("PATCH", "a-9", { parent_id: "a-1" }))).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    await consistent();
  });

  it("moves a page and its subtree into the mover's Private section and back, dropping its shares", async () => {
    expect(await statuses("bob", op("PATCH", "a-0", { scope: "private", parent_id: null }))).toEqual(["applied"]);
    const { rows } = await db.query("SELECT DISTINCT scope, owner_id FROM page WHERE id IN (SELECT id FROM subtree('a-0'))");
    expect(rows).toEqual([{ scope: "private", owner_id: "bob" }]);
    expect((await actualGuestPages(db, "ws-a")).some((r) => r.user_id === "gina")).toBe(false);
    expect(await statuses("bob", op("PATCH", "a-0", { scope: "workspace", parent_id: null }))).toEqual(["applied"]);
    expect(await statuses("alice", op("PATCH", "a-1", { title: "Seen again" }))).toEqual(["applied"]);
    await consistent();
  });

  it("reorders a page, and guests get the new sort key", async () => {
    expect(await statuses("bob", op("PATCH", "a-1", { sort_key: "zz" }))).toEqual(["applied"]);
    expect((await actualGuestPages(db, "ws-a")).find((r) => r.id === "gina:a-1")?.sort_key).toBe("zz");
    await consistent();
  });

  it("lets edit win over view where shares overlap, at either depth", async () => {
    // gus: view on a-0, edit on a-1 below it. gina: edit on a-0 (beforeEach), view on a-1 below it.
    await share(pool, "ws-a", "a-0", "gus", "view");
    await share(pool, "ws-a", "a-1", "gus", "edit");
    await share(pool, "ws-a", "a-1", "gina", "view");
    expect(await levels("gus")).toEqual(expect.arrayContaining(["a-0=view", "a-2=view", "a-1=edit", "a-4=edit", "b-0=view"]));
    expect((await levels("gina")).every((l) => l.endsWith("=edit"))).toBe(true);
    expect(await statuses("gus", op("PATCH", "a-4", { title: "edit share" }), op("PATCH", "a-2", { title: "view share" }))).toEqual(["applied", "rejected:not_found"]);
    await consistent();
  });

  it("follows role changes: a promoted guest loses guest rows and can edit everything; a demoted member gains them", async () => {
    await changeRole(pool, "ws-a", "gina", "member");
    expect(await levels("gina")).toEqual([]);
    expect(await statuses("gina", op("PATCH", "b-1", { title: "now a member" }))).toEqual(["applied"]);
    await share(pool, "ws-a", "b-0", "bob", "view");
    expect(await levels("bob")).toEqual([]);
    await changeRole(pool, "ws-a", "bob", "guest");
    expect((await levels("bob")).sort()).toEqual(["b-0=view", "b-1=view", "b-2=view", "b-3=view", "b-4=view"]);
    expect(await statuses("bob", op("PATCH", "a-1", { title: "no longer" }))).toEqual(["rejected:not_found"]);
    // And back: the share was kept, so making gina a guest again restores her access.
    await changeRole(pool, "ws-a", "gina", "guest");
    expect(await levels("gina")).toHaveLength(10);
    await consistent();
  });

  it("deletes a trashed page and its subtree for an owner", async () => {
    await statuses("alice", op("PATCH", "a-1", { trashed_at: "x" }));
    expect(await statuses("alice", op("DELETE", "a-1"))).toEqual(["applied"]);
    expect((await db.query("SELECT id FROM page WHERE id IN ('a-1', 'a-4', 'a-5', 'a-6')")).rowCount).toBe(0);
    await consistent();
  });
});

describe("negative", () => {
  it("rejects one operation in a batch and applies the rest", async () => {
    const results = await statuses(
      "bob",
      op("PATCH", "a-1", { title: "Fine" }),
      op("PATCH", "x-1", { title: "Another workspace" }),
      op("PATCH", "a-2", { title: "Also fine" }),
    );
    expect(results).toEqual(["applied", "rejected:not_found", "applied"]);
    expect(await title("a-2")).toBe("Also fine");
    expect(await title("x-1")).toBe("Page x-1");
  });

  it("refuses a move that would make a cycle", async () => {
    expect(await statuses("alice", op("PATCH", "a-0", { parent_id: "a-4" }), op("PATCH", "a-1", { parent_id: "a-1" }))).toEqual(["rejected:cycle", "rejected:cycle"]);
    expect(await parent("a-0")).toBeNull();
  });

  it("resolves two offline moves that together make a cycle: the second is rejected", async () => {
    // Device 1 moved b-0 under a-0 while device 2 moved a-0 under b-0.
    expect(await statuses("alice", op("PATCH", "b-0", { parent_id: "a-0" }))).toEqual(["applied"]);
    expect(await statuses("bob", op("PATCH", "a-0", { parent_id: "b-0" }))).toEqual(["rejected:cycle"]);
  });

  it("gives the same answer for a forbidden page, a missing page and an id taken in another workspace", async () => {
    expect(await statuses("bob", op("PATCH", "x-0", { title: "?" }), op("PATCH", "nope", { title: "?" }), op("PUT", "x-1", { workspace_id: "ws-a", sort_key: "a" }))).toEqual([
      "rejected:not_found",
      "rejected:not_found",
      "rejected:not_found",
    ]);
  });

  it("refuses what a guest may not do", async () => {
    expect(
      await statuses(
        "gus",
        op("PATCH", "b-1", { title: "view only" }),
        op("PUT", "g-1", { workspace_id: "ws-a", sort_key: "a" }),
        op("PUT", "g-2", { workspace_id: "ws-a", parent_id: "b-0", sort_key: "a" }),
        op("PATCH", "a-1", { title: "not shared" }),
        op("PUT", "g-3", { workspace_id: "ws-a", scope: "private", sort_key: "a" }),
      ),
    ).toEqual(["rejected:not_found", "rejected:not_found", "rejected:not_found", "rejected:not_found", "rejected:not_found"]);
    expect(
      await statuses("gina", op("PATCH", "a-1", { parent_id: null }), op("PATCH", "a-2", { parent_id: "b-0" }), op("PATCH", "a-3", { scope: "private", parent_id: null }), op("DELETE", "a-4")),
    ).toEqual(["rejected:not_found", "rejected:not_found", "rejected:not_found", "rejected:not_found"]);
  });

  it("refuses a removed member's whole batch, one rejection each", async () => {
    await db.query("DELETE FROM member WHERE user_id = 'bob'");
    expect(await statuses("bob", op("PATCH", "a-1", { title: "x" }), op("PUT", "n-1", { workspace_id: "ws-a", sort_key: "a" }))).toEqual(["rejected:not_found", "rejected:not_found"]);
  });

  it("keeps Private pages from everyone but their owner, admins included", async () => {
    await insertTree(db, { workspaceId: "ws-a", prefix: "p", count: 2, scope: "private", ownerId: "bob" });
    expect(await statuses("alice", op("PATCH", "p-0", { title: "owner peeking" }))).toEqual(["rejected:not_found"]);
    expect(await statuses("bob", op("PATCH", "p-1", { title: "mine" }), op("PATCH", "p-1", { parent_id: "a-0" }))).toEqual(["applied", "rejected:not_found"]);
  });

  it("rejects the same opId with a different payload", async () => {
    const first = op("PATCH", "a-1", { title: "One" });
    await apply("alice", upload(first));
    const reused = op("PATCH", "a-1", { title: "Two" }, { opId: first.opId });
    expect(await statuses("alice", reused)).toEqual(["rejected:payload_mismatch"]);
    expect(await title("a-1")).toBe("One");
  });

  it("rejects bad values, unknown columns and members deleting from the trash", async () => {
    expect(
      await statuses(
        "bob",
        op("PATCH", "a-1", { owner_id: "bob" }),
        op("PATCH", "a-2", { title: 7 }),
        op("PATCH", "a-3", { sort_key: null }),
        op("PUT", "n-1", { workspace_id: "ws-a" }),
        op("DELETE", "a-4"),
      ),
    ).toEqual(["rejected:invalid", "rejected:invalid", "rejected:invalid", "rejected:invalid", "rejected:not_found"]);
    expect(await statuses("alice", op("DELETE", "a-4"))).toEqual(["rejected:invalid"]);
  });

  it("removes a guest's rows and refuses their writes when they leave the workspace", async () => {
    await changeRole(pool, "ws-a", "gina", null);
    expect(await levels("gina")).toEqual([]);
    expect(await statuses("gina", op("PATCH", "a-1", { title: "gone" }))).toEqual(["rejected:not_found"]);
    await consistent();
  });

  it("refuses a page changing section without saying where it goes", async () => {
    expect(await statuses("bob", op("PATCH", "a-1", { scope: "private" }))).toEqual(["rejected:invalid"]);
    const { rows } = await db.query("SELECT scope FROM page WHERE id = 'a-1'");
    expect(rows).toEqual([{ scope: "workspace" }]);
  });

  it("refuses a guest's guest_page write to another user's row, an empty page id, or a column they can't set", async () => {
    const gp = (kind: "PATCH" | "PUT", id: string, data: Record<string, unknown>) => ({ ...op(kind, id, data), table: "guest_page" as const });
    expect(
      await statuses("gina", gp("PATCH", "gus:b-1", { title: "not mine" }), gp("PATCH", "gina:", { title: "empty" }), gp("PATCH", "gina:a-2", { owner_id: "gina" })),
    ).toEqual(["rejected:not_found", "rejected:not_found", "rejected:invalid"]);
    // Derived columns are ignored, not applied: a guest can't raise their own level.
    expect(await statuses("gina", gp("PATCH", "gina:a-3", { level: "edit", title: "ok" }))).toEqual(["applied"]);
    await share(pool, "ws-a", "a-0", "gina", "view");
    expect(await statuses("gina", gp("PATCH", "gina:a-3", { level: "edit", title: "still view" }))).toEqual(["rejected:not_found"]);
  });

  it("makes an upload wait while another transaction holds the workspace's access lock", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const locked = underLock(pool, "ws-a", () => held);
    await new Promise((r) => setTimeout(r, 50));
    let done = false;
    const upload1 = apply("alice", upload(op("PATCH", "a-1", { title: "waited" }))).then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    release();
    await locked;
    expect((await upload1).map((r) => r.status)).toEqual(["applied"]);
  });

  it("rolls back everything, ledger included, on a server error, so the retry applies", async () => {
    const rename = op("PATCH", "a-1", { title: "Retried" });
    // A deadlock-class error (40P01) isn't the client's fault: simulate it with a trigger.
    await db.query(`CREATE FUNCTION spike_boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom' USING ERRCODE = '40P01'; END $$`);
    await db.query("CREATE TRIGGER spike_boom BEFORE UPDATE ON page FOR EACH ROW EXECUTE FUNCTION spike_boom()");
    try {
      await expect(apply("alice", upload(op("PATCH", "a-2", { title: "Before" }), rename))).rejects.toThrow("boom");
    } finally {
      await db.query("DROP TRIGGER spike_boom ON page");
      await db.query("DROP FUNCTION spike_boom()");
    }
    expect((await db.query("SELECT 1 FROM write_ledger")).rowCount).toBe(0);
    expect(await statuses("alice", rename)).toEqual(["applied"]);
  });
});

describe("edge cases", () => {
  it("expires operations older than 30 days and refuses ones from the future", async () => {
    const old = op("PATCH", "a-1", { title: "old" }, { createdAt: NOW - MAX_AGE_MS - 1 });
    const edge = op("PATCH", "a-2", { title: "just in time" }, { createdAt: NOW - MAX_AGE_MS });
    const ahead = op("PATCH", "a-3", { title: "ahead" }, { createdAt: NOW + MAX_SKEW_MS + 1 });
    expect(await statuses("alice", old, edge, ahead)).toEqual(["expired", "applied", "rejected:clock"]);
  });

  it("skips later operations on a row after one on it fails, but not other rows", async () => {
    expect(await statuses("bob", op("PATCH", "a-1", { title: 1 }), op("PATCH", "a-1", { title: "after" }), op("PATCH", "a-2", { title: "other row" }))).toEqual([
      "rejected:invalid",
      "skipped:dependency",
      "applied",
    ]);
    expect(await title("a-1")).toBe("Page a-1");
  });

  it("treats an operation that changes nothing as applied", async () => {
    expect(await statuses("alice", op("PATCH", "a-1", {}), op("PATCH", "a-1", { parent_id: "a-0" }))).toEqual(["applied", "applied"]);
  });

  it("does not deadlock when two requests touch two workspaces in opposite orders", async () => {
    await addMember(db, "ws-b", "alice", "member");
    const one = upload(op("PATCH", "a-1", { title: "1" }), op("PATCH", "x-1", { title: "1" }));
    const two = upload(op("PATCH", "x-2", { title: "2" }), op("PATCH", "a-2", { title: "2" }));
    const results = await Promise.all([apply("alice", one), apply("alice", { ...two, installId: "install-2" })]);
    expect(results.flat().every((r) => r.status === "applied")).toBe(true);
  });

  it("applies 1,000 operations in one request, each in its own savepoint", async () => {
    const ops = Array.from({ length: 1_000 }, (_, i) => op("PATCH", `a-${i % 10}`, { title: `t${i}` }));
    const started = performance.now();
    const results = await apply("alice", upload(...ops));
    const ms = performance.now() - started;
    expect(results.filter((r) => r.status === "applied")).toHaveLength(1_000);
    expect(await title("a-9")).toBe("t999");
    console.log(`1,000 operations in one request: ${Math.round(ms)} ms`);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM write_ledger WHERE status = 'applied'");
    expect(rows).toEqual([{ n: 1_000 }]);
  }, 60_000);

  it("gets a move right that is uploaded while a share above it is still being written", async () => {
    // The share holds the workspace lock and stays uncommitted while the move arrives. Without the lock,
    // each would compute guest rows without seeing the other, and gus would never get b-1's subtree.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let shared!: () => void;
    const sharing = new Promise<void>((r) => (shared = r));
    const shareTx = underLock(pool, "ws-a", async (tx) => {
      await setShare(tx, "ws-a", "a-0", "gus", "view");
      shared();
      await held;
    });
    await sharing;
    const move = apply("alice", upload(op("PATCH", "b-1", { parent_id: "a-0" })));
    await new Promise((r) => setTimeout(r, 200));
    release();
    await shareTx;
    expect((await move).map((r) => r.status)).toEqual(["applied"]);
    expect(await levels("gus")).toContain("b-1=view");
    await consistent();
  });

  it("stays equal to the oracle through a random sequence of shares, moves and role changes, run in pairs", async () => {
    // A fixed pseudo-random sequence; each pair starts at the same moment on separate connections.
    // Overlaps here are rare, so the test above is the one that proves the lock.
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    const pages = [...Array.from({ length: 10 }, (_, i) => `a-${i}`), ...Array.from({ length: 5 }, (_, i) => `b-${i}`)];
    const guests = ["gina", "gus"];
    const change = () => {
      const kind = next(3);
      if (kind === 0) return share(pool, "ws-a", pages[next(pages.length)]!, guests[next(2)]!, (["view", "edit", null] as const)[next(3)]!);
      if (kind === 1) return changeRole(pool, "ws-a", guests[next(2)]!, (["guest", "member"] as const)[next(2)]!);
      const target = pages[next(pages.length)]!;
      const parent = next(4) === 0 ? null : pages[next(pages.length)]!;
      return apply("alice", { installId: `race-${next(1_000_000)}`, ops: [op("PATCH", target, { parent_id: parent })] });
    };
    for (let round = 0; round < 25; round++) {
      await Promise.all([change(), change()]);
      await consistent();
    }
    // No race left a cycle: every page's chain of parents reaches the top.
    const { rows } = await db.query<{ id: string; parent_id: string | null }>("SELECT id, parent_id FROM page WHERE workspace_id = 'ws-a'");
    const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
    for (const { id } of rows) {
      let at: string | null | undefined = id;
      for (let steps = 0; at; steps++) {
        expect(steps).toBeLessThan(rows.length);
        at = parentOf.get(at);
      }
    }
  }, 60_000);

  it("handles Unicode titles and a page with no shares above it", async () => {
    expect(await statuses("alice", op("PUT", "n-1", { workspace_id: "ws-a", title: "Ünïcode 📄 名前", sort_key: "a" }))).toEqual(["applied"]);
    expect(await title("n-1")).toBe("Ünïcode 📄 名前");
    await consistent();
  });
});
