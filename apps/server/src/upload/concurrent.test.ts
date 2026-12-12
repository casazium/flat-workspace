import { oracleGuestRows, sortRows } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { redeem, startRedemption } from "../accounts.ts";
import { createInvite, InviteError } from "../invites.ts";
import { applyUpload, type Result } from "./apply.ts";
import { Refusal } from "./changes.ts";
import { parseUpload } from "./parse.ts";
import { guestRowsOf, loadWorld, lockWorkspaces } from "./store.ts";

/**
 * The plan's concurrent property test (docs/design/m2-sync.md, "Concurrency"; M2 PR 8c): random pairs of access
 * changes run at the same moment against Postgres, from every writer that changes access (uploads of pages, shares,
 * roles and removals; invite redemption), and afterwards the stored guest table must equal the
 * from-scratch oracle and no page may be its own ancestor.
 *
 * Two writes started together rarely overlap by chance. So each pair starts while a third connection holds the
 * workspace's access lock, and both are released together: with the lock they run one after the other, and without
 * it they run side by side on the same snapshot, which is the race the lock is for. Removing the lock from any of
 * these writers makes this test fail.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const WS = "w_race";
const OWNER = "u_owner";
const GUESTS = ["u_gina", "u_gus", "u_mo"] as const;
const PAGES = Array.from({ length: 12 }, (_, i) => `p${i}`);

beforeAll(async () => {
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Race')", [WS]);
  for (const user of [OWNER, ...GUESTS]) {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
    await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $1)", [user]);
  }
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, 'u_gina', 'guest'), ($1, 'u_gus', 'guest'), ($1, 'u_mo', 'member')", [
    WS,
    OWNER,
  ]);
  // Two trees, p0 ─ p1 ─ p2 ─ p3 and p6 ─ p7, and loose pages, for moves and shares to act on.
  const parents: Record<string, string> = { p1: "p0", p2: "p1", p3: "p2", p7: "p6" };
  for (const page of PAGES) {
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key, created_by) VALUES ($1, $2, $3, $1, 'a', $4)", [page, WS, parents[page] ?? null, OWNER]);
  }
});

let opCount = 0;
async function upload(actor: string, op: "PUT" | "PATCH" | "DELETE", table: string, id: string, data?: Record<string, unknown>): Promise<Result> {
  const metadata = JSON.stringify({ opId: `race_${++opCount}`, createdAt: Date.now() });
  const parsed = parseUpload({ installId: `install_${opCount}`, ops: [{ op, table, id, ...(data === undefined ? {} : { data }), metadata }] });
  return (await applyUpload(pool, actor, parsed)).results[0]!;
}

/** Joins (or rejoins) a person through an invite, as the API does. A current member keeps their role. */
async function rejoin(user: string, role: "guest" | "member"): Promise<void> {
  const invite = await createInvite(pool, WS, { role });
  const { secret } = await startRedemption(pool, invite.secret);
  await redeem(pool, secret, user);
}

/** Refusals are outcomes the race may produce; anything else is a failure of the test. */
async function settle(write: Promise<unknown>): Promise<void> {
  try {
    await write;
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof InviteError)) throw error;
  }
}

/** A fixed pseudo-random sequence, so a failure can be replayed. */
function random(seed: number): (n: number) => number {
  let state = seed;
  return (n) => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state % n;
  };
}

function changer(next: (n: number) => number): () => Promise<unknown> {
  let made = 0;
  const pick = <T,>(items: readonly T[]): T => items[next(items.length)]!;
  const anyPage = async () => pick((await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND scope = 'workspace' ORDER BY id", [WS])).rows.map((r) => r.id));
  return async () => {
    const page = await anyPage();
    switch (next(10)) {
      case 0:
        return upload(OWNER, "PUT", "page_share", `${pick(GUESTS)}:${page}`, { level: pick(["view", "comment", "edit"]) });
      case 1:
        return upload(OWNER, "DELETE", "page_share", `${pick(GUESTS)}:${page}`);
      case 2:
        return upload(OWNER, "PATCH", "workspace_member", `${pick(GUESTS)}:${WS}`, { role: pick(["guest", "member"]) });
      case 3:
        return next(2) === 0 ? upload(OWNER, "DELETE", "workspace_member", `${pick(GUESTS)}:${WS}`) : rejoin(pick(GUESTS), pick(["guest", "member"]));
      case 4:
        return upload(OWNER, "PATCH", "page", page, { parent_id: next(4) === 0 ? null : await anyPage() });
      case 5:
        return upload(OWNER, "PUT", "page", `race_page_${++made}_${next(1_000_000)}`, { workspace_id: WS, parent_id: page, title: "new", sort_key: "b" });
      case 6:
        return upload(OWNER, "PATCH", "page", page, { trashed_at: next(2) === 0 ? null : new Date().toISOString() });
      case 7:
        return upload(OWNER, "PATCH", "page", page, { title: `renamed ${next(100)}` });
      case 8:
        return upload(OWNER, "PUT", "page", `race_top_${++made}_${next(1_000_000)}`, { workspace_id: WS, title: "top", sort_key: "c" });
      default:
        return upload(OWNER, "PATCH", "page", page, { parent_id: page === "p0" ? null : "p0" });
    }
  };
}

/** Runs writes that start at one moment: queued behind a held access lock, then released together. */
async function together(writes: ReadonlyArray<() => Promise<unknown>>): Promise<void> {
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await lockWorkspaces(holder, [WS]);
    const running = writes.map((write) => settle(write()));
    // Long enough for each write to reach the lock (or, without one, to read the same state as the other).
    await new Promise((resolve) => setTimeout(resolve, 40));
    await holder.query("COMMIT");
    await Promise.all(running);
  } finally {
    holder.release();
  }
}

async function expectConsistent(): Promise<void> {
  const client = pool as unknown as pg.ClientBase;
  const ids = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1", [WS])).rows.map((r) => r.id);
  expect(sortRows(await guestRowsOf(client, ids))).toEqual(oracleGuestRows(await loadWorld(client, [WS])));
  // No race left a cycle: every page's chain of parents reaches the top.
  const { rows } = await pool.query<{ id: string; parent_id: string | null }>("SELECT id, parent_id FROM app.page WHERE workspace_id = $1", [WS]);
  const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
  for (const { id } of rows) {
    let at: string | null | undefined = id;
    for (let steps = 0; at; steps++) {
      expect(steps).toBeLessThan(rows.length);
      at = parentOf.get(at);
    }
  }
}

describe("positive", () => {
  it("keeps the guest table equal to the oracle through random pairs of access changes from every writer, started together", async () => {
    const change = changer(random(8));
    // Every guest starts with a share, so there are guest rows for the races to get wrong.
    for (const guest of GUESTS) await upload(OWNER, "PUT", "page_share", `${guest}:p0`, { level: "view" });
    await expectConsistent();
    for (let round = 0; round < 40; round++) {
      await together([change, change]);
      await expectConsistent();
    }
    // The sequence did reach the cases that matter: guests with rows, and pages under shares.
    expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_page")).rows[0].n).toBeGreaterThan(0);
  }, 60_000);
});

describe("negative", () => {
  it("refuses one of two moves that together would make a cycle", async () => {
    for (let round = 0; round < 5; round++) {
      await upload(OWNER, "PATCH", "page", "p10", { parent_id: null });
      await upload(OWNER, "PATCH", "page", "p11", { parent_id: null });
      const results: Result[] = [];
      await together([
        async () => results.push(await upload(OWNER, "PATCH", "page", "p10", { parent_id: "p11" })),
        async () => results.push(await upload(OWNER, "PATCH", "page", "p11", { parent_id: "p10" })),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(["applied", "rejected:cycle"]);
      await expectConsistent();
    }
  });

  it("never leaves a removed guest with rows when their removal races a new share to them", async () => {
    for (let round = 0; round < 5; round++) {
      await rejoin("u_gus", "guest");
      await together([() => upload(OWNER, "DELETE", "workspace_member", `u_gus:${WS}`), () => upload(OWNER, "PUT", "page_share", `u_gus:p6`, { level: "edit" })]);
      expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_page WHERE user_id = 'u_gus'")).rows[0].n).toBe(0);
      await expectConsistent();
    }
  });
});

describe("edge cases", () => {
  it("makes an upload and an invite's redemption wait for the workspace's access lock", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await lockWorkspaces(holder, [WS]);
      const finished: string[] = [];
      const writes = [
        upload(OWNER, "PATCH", "page", "p4", { title: "waited" }).then(() => finished.push("upload")),
        rejoin("u_mo", "member").then(() => finished.push("redeem")),
      ];
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(finished).toEqual([]);
      await holder.query("COMMIT");
      await Promise.all(writes);
      expect(finished.sort()).toEqual(["redeem", "upload"]);
      expect((await pool.query("SELECT title FROM app.page WHERE id = 'p4'")).rows[0].title).toBe("waited");
    } finally {
      holder.release();
    }
  });

  it("serializes a guest rejoining against shares and moves under their pages, many at once", async () => {
    await upload(OWNER, "PUT", "page_share", `u_gina:p0`, { level: "view" });
    await upload(OWNER, "DELETE", "workspace_member", `u_gina:${WS}`);
    await together([
      () => rejoin("u_gina", "guest"),
      () => upload(OWNER, "PATCH", "page", "p6", { parent_id: "p3" }),
      () => upload(OWNER, "PUT", "page_share", `u_gina:p8`, { level: "edit" }),
      () => upload(OWNER, "PUT", "page", "race_late", { workspace_id: WS, parent_id: "p0", title: "late", sort_key: "d" }),
    ]);
    await expectConsistent();
    expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_page WHERE user_id = 'u_gina'")).rows[0].n).toBeGreaterThan(0);
  });
});
