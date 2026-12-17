import { column, PowerSyncDatabase, Schema, Table, type AbstractPowerSyncDatabase } from "@powersync/node";
import { databaseUrl, migrate, newPool } from "@workspace/db";
import { AUDIENCE, DEV_POWERSYNC_SECRET, DEV_SECRET, issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyUpload } from "./upload/apply.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * The streams (powersync/sync-config.yaml) against the real PowerSync service, with real clients (M2 PR 9a): who
 * receives which rows, and that rows leave a device when access goes. It needs `powersync-app` from
 * spikes/row-sync/docker-compose.yml, started after migrating, and writes to the database it replicates
 * (DATABASE_URL), under ids unique to this run, so it can't use a fresh database per file as other tests do.
 *
 * Every check that a row is absent first waits for a row the same person should have that arrived later, so it can't
 * pass just because sync hadn't happened yet.
 */

const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const WAIT_MS = 15_000;
const pool = newPool(databaseUrl(), 4);
const run = randomBytes(4).toString("hex");
const id = (name: string) => `${name}_${run}`;

const schema = new Schema({
  workspace: new Table({ name: column.text, links_enabled: column.integer }),
  workspace_member: new Table({ workspace_id: column.text, user_id: column.text, role: column.text }),
  profile: new Table({ name: column.text }),
  legacy_member: new Table({ workspace_id: column.text, name: column.text, account_id: column.text }),
  page: new Table({ workspace_id: column.text, parent_id: column.text, scope: column.text, title: column.text, icon: column.text, sort_key: column.text, trashed_at: column.text, created_by: column.text }),
  page_share: new Table({ page_id: column.text, user_id: column.text, level: column.text }),
  guest_page: new Table({ user_id: column.text, page_id: column.text, workspace_id: column.text, level: column.text, title: column.text, icon: column.text, parent_id: column.text, sort_key: column.text, trashed_at: column.text }),
  // token_hash is here only to show that it never arrives.
  page_link: new Table({ page_id: column.text, workspace_id: column.text, token_hash: column.text, created_by: column.text, created_at: column.text, revoked_at: column.text }),
});

const clients: Array<{ db: PowerSyncDatabase; dir: string }> = [];

/** A device signed in as `userId`. It only reads: these tests write through the server's own functions. */
async function device(userId: string, { audience = POWERSYNC_AUDIENCE } = {}): Promise<AbstractPowerSyncDatabase> {
  const dir = mkdtempSync(join(tmpdir(), "fw-powersync-"));
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: `${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } } });
  clients.push({ db, dir });
  await db.init();
  await db.connect(
    {
      fetchCredentials: async () => ({ endpoint: SERVICE, token: issueToken({ sub: userId, name: userId }, { secret: audience === POWERSYNC_AUDIENCE ? DEV_POWERSYNC_SECRET : DEV_SECRET, audience }) }),
      uploadData: async () => {},
    },
    { retryDelayMs: 200 },
  );
  return db;
}

/** Waits until `query` returns what `ready` accepts, and answers it. */
async function until<T>(db: AbstractPowerSyncDatabase, sql: string, ready: (rows: T[]) => boolean, params: unknown[] = []): Promise<T[]> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const rows = await db.getAll<T>(sql, params);
    if (ready(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`timed out waiting on ${sql}: last saw ${JSON.stringify(rows)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const ids = async (db: AbstractPowerSyncDatabase, table: string) => (await db.getAll<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)).map((r) => r.id);
const has = (want: string) => (rows: Array<{ id: string }>) => rows.some((r) => r.id === want);

async function account(name: string): Promise<string> {
  const user = id(name);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2)", [user, name]);
  return user;
}
let opCount = 0;
async function upload(actor: string, op: "PUT" | "PATCH" | "DELETE", table: string, rowId: string, data?: Record<string, unknown>): Promise<string> {
  const metadata = JSON.stringify({ opId: `ps_${run}_${++opCount}`, createdAt: Date.now() });
  const parsed = parseUpload({ installId: `ps_${run}`, ops: [{ op, table, id: rowId, ...(data === undefined ? {} : { data }), metadata }] });
  return (await applyUpload(pool, actor, parsed)).results[0]!.status;
}

// One workspace: an owner, a member, two guests, an M1 member, pages A ─ A1 and B, each person's Private page, and a
// stranger in no workspace. Gina's share of A gives her A and A1.
const W = id("w");
const [A, A1, B] = [id("pA"), id("pA1"), id("pB")];
let owner: string, member: string, gina: string, gus: string, stranger: string;

beforeAll(async () => {
  const live = await fetch(`${SERVICE}/probes/liveness`).then(
    (r) => r.ok,
    () => false,
  );
  if (!live) throw new Error(`PowerSync isn't reachable at ${SERVICE}: migrate, then start powersync-app (CLAUDE.md, "Commands")`);
  await migrate(pool);
  [owner, member, gina, gus, stranger] = [await account("olive"), await account("max"), await account("gina"), await account("gus"), await account("stan")];
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Streams')", [W]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest'), ($1, $5, 'guest')", [
    W,
    owner,
    member,
    gina,
    gus,
  ]);
  // An M1 member (M2 PR 13b), linked to the owner's account.
  await pool.query("INSERT INTO app.legacy_member (id, workspace_id, name, account_id) VALUES ($1, $2, 'Legacy Lou', $3)", [id("legacy"), W, owner]);
  await pool.query(
    `INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key, created_by) VALUES ($1, $4, NULL, 'A', 'a', $5), ($2, $4, $1, 'A1 ünï 📄', 'a', $5), ($3, $4, NULL, 'B', 'b', $5)`,
    [A, A1, B, W, owner],
  );
  for (const who of [owner, member]) {
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, scope, owner_id, created_by) VALUES ($1, $2, 'mine', 'a', 'private', $3, $3)", [`${who}_private`, W, who]);
  }
  expect(await upload(owner, "PUT", "page_share", `${gina}:${A}`, { level: "view" })).toBe("applied");
});

afterAll(async () => {
  for (const { db, dir } of clients) {
    await db.disconnectAndClear().catch(() => {});
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  await pool.query("DELETE FROM app.workspace WHERE id = $1", [W]);
  await pool.query(`DELETE FROM auth."user" WHERE id LIKE $1`, [`%_${run}`]);
  await pool.end();
});

describe("positive", () => {
  it("gives a member the workspace, everyone in it, its pages and shares, and their own Private page, not others'", async () => {
    const db = await device(member);
    // The share is the last row beforeAll writes, so once it is here everything written before it is too.
    await until(db, "SELECT id FROM page_share", has(`${gina}:${A}`));
    expect(await ids(db, "workspace")).toEqual([W]);
    expect(await ids(db, "page")).toEqual([A, A1, B, `${member}_private`].sort());
    expect(await ids(db, "workspace_member")).toEqual([owner, member, gina, gus].map((u) => `${u}:${W}`).sort());
    expect(await ids(db, "profile")).toEqual([owner, member, gina, gus].sort());
    expect(await db.getAll("SELECT id, workspace_id, name, account_id FROM legacy_member")).toEqual([{ id: id("legacy"), workspace_id: W, name: "Legacy Lou", account_id: owner }]);
    expect(await db.getAll("SELECT id, page_id, user_id, level FROM page_share")).toEqual([{ id: `${gina}:${A}`, page_id: A, user_id: gina, level: "view" }]);
    expect(await ids(db, "guest_page")).toEqual([]);
    expect((await db.get<{ title: string; scope: string }>("SELECT title, scope FROM page WHERE id = ?", [A1]))).toEqual({ title: "A1 ünï 📄", scope: "workspace" });
  });

  it("gives a guest their shared pages as guest rows, and the people they may see, never other guests", async () => {
    const db = await device(gina);
    const rows = await until<{ id: string; title: string; level: string }>(db, "SELECT id, title, level FROM guest_page ORDER BY title", (r) => r.length === 2);
    expect(rows).toEqual([
      { id: `${gina}:${A}`, title: "A", level: "view" },
      { id: `${gina}:${A1}`, title: "A1 ünï 📄", level: "view" },
    ]);
    expect(await ids(db, "workspace")).toEqual([W]);
    expect(await ids(db, "workspace_member")).toEqual([owner, member, gina].map((u) => `${u}:${W}`).sort());
    expect(await ids(db, "profile")).toEqual([owner, member, gina].sort());
    expect(await ids(db, "legacy_member")).toEqual([id("legacy")]);
    expect(await ids(db, "page")).toEqual([]);
    expect(await ids(db, "page_share")).toEqual([]);
    expect(await ids(db, "page_link")).toEqual([]);
  });

  it("gives owners and members the workspace's links, revoked ones too, with who made them, but never a token's hash", async () => {
    const [live, gone] = [id("link_live"), id("link_gone")];
    const hash = (n: number) => randomBytes(32).toString("hex").slice(0, 63) + String(n);
    expect(await upload(member, "PUT", "page_link", live, { page_id: A, token_hash: hash(1) })).toBe("applied");
    expect(await upload(member, "PUT", "page_link", gone, { page_id: A1, token_hash: hash(2) })).toBe("applied");
    expect(await upload(owner, "PATCH", "page_link", gone, { revoked_at: new Date().toISOString() })).toBe("applied");
    for (const who of [owner, member]) {
      const db = await device(who);
      type Row = { id: string; page_id: string; workspace_id: string; token_hash: string | null; created_by: string; revoked: number };
      const rows = await until<Row>(
        db,
        "SELECT id, page_id, workspace_id, token_hash, created_by, revoked_at IS NOT NULL AS revoked FROM page_link ORDER BY id",
        (r) => r.length === 2 && r.some((l) => l.id === gone && l.revoked === 1),
      );
      expect(rows).toEqual([
        { id: gone, page_id: A1, workspace_id: W, token_hash: null, created_by: member, revoked: 1 },
        { id: live, page_id: A, workspace_id: W, token_hash: null, created_by: member, revoked: 0 },
      ]);
      const made = await db.get<{ created_at: string }>("SELECT created_at FROM page_link WHERE id = ?", [live]);
      expect(Number.isNaN(Date.parse(made!.created_at))).toBe(false);
    }
    // A guest who sees the linked page still gets no links.
    const gina_ = await device(gina);
    await until(gina_, "SELECT id FROM guest_page", (r) => r.length > 0);
    expect(await ids(gina_, "page_link")).toEqual([]);
  });
});

describe("negative", () => {
  it("gives a person in no workspace only their own profile, and a guest with no shares no pages", async () => {
    const stan = await device(stranger);
    await until(stan, "SELECT id FROM profile", has(stranger));
    for (const table of ["workspace", "workspace_member", "page", "page_share", "guest_page", "legacy_member", "page_link"]) expect(await ids(stan, table)).toEqual([]);
    const gusDb = await device(gus);
    await until(gusDb, "SELECT id FROM workspace_member", has(`${owner}:${W}`));
    expect(await ids(gusDb, "guest_page")).toEqual([]);
    expect(await ids(gusDb, "page")).toEqual([]);
    expect(await ids(gusDb, "workspace_member")).not.toContain(`${gina}:${W}`);
  });

  it("refuses a token made for page bodies, and no token at all", async () => {
    const stream = (token?: string) =>
      fetch(`${SERVICE}/sync/stream`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
        body: JSON.stringify({ raw_data: true }),
      });
    const wrong = await stream(issueToken({ sub: member, name: "max" }, { secret: DEV_SECRET, audience: AUDIENCE }));
    expect(wrong.status).toBe(401);
    await wrong.body?.cancel();
    const none = await stream();
    expect(none.status).toBe(401);
    await none.body?.cancel();
    const forged = await stream(issueToken({ sub: member, name: "max" }, { secret: `${DEV_POWERSYNC_SECRET}-not-the-key`, audience: POWERSYNC_AUDIENCE }));
    expect(forged.status).toBe(401);
    await forged.body?.cancel();
    // Signed with the secret apps/sync holds: PowerSync has a key of its own now (M7 PR 6f; decision 0096).
    const shared = await stream(issueToken({ sub: member, name: "max" }, { secret: DEV_SECRET, audience: POWERSYNC_AUDIENCE }));
    expect(shared.status).toBe(401);
    await shared.body?.cancel();
    const own = await stream(issueToken({ sub: member, name: "max" }, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }));
    expect(own.status).toBe(200);
    await own.body?.cancel();
  });
});

describe("edge cases", () => {
  it("takes rows off a guest's device when their share goes, and brings them back with a new one", async () => {
    const db = await device(gina);
    await until(db, "SELECT id FROM guest_page", (r) => r.length === 2);
    expect(await upload(owner, "DELETE", "page_share", `${gina}:${A}`)).toBe("applied");
    await until(db, "SELECT id FROM guest_page", (r) => r.length === 0);
    expect(await upload(owner, "PUT", "page_share", `${gina}:${B}`, { level: "edit" })).toBe("applied");
    expect(await until<{ id: string; level: string }>(db, "SELECT id, level FROM guest_page", (r) => r.length === 1)).toEqual([{ id: `${gina}:${B}`, level: "edit" }]);
  });

  it("takes a removed member's workspace, its pages and their Private page off their device, and returns them on rejoining", async () => {
    const db = await device(member);
    await until(db, "SELECT id FROM page", has(`${member}_private`));
    expect(await upload(owner, "DELETE", "workspace_member", `${member}:${W}`)).toBe("applied");
    await until(db, "SELECT id FROM page", (r) => r.length === 0);
    for (const table of ["workspace", "workspace_member", "page_share", "legacy_member"]) expect(await ids(db, table)).toEqual([]);
    expect(await ids(db, "profile")).toEqual([member]);
    // The Private page is kept on the server, unseen (decision 6), and comes back with the membership.
    expect((await pool.query("SELECT owner_removed FROM app.page WHERE id = $1", [`${member}_private`])).rows).toEqual([{ owner_removed: true }]);
    await pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE workspace_id = $1 AND user_id = $2", [W, member]);
    await until(db, "SELECT id FROM page", has(`${member}_private`));
  });

  it("syncs a trashed page with when it was trashed, so the trash works offline", async () => {
    const db = await device(owner);
    await until(db, "SELECT id FROM page", has(B));
    expect(await upload(owner, "PATCH", "page", B, { trashed_at: new Date().toISOString() })).toBe("applied");
    const [row] = await until<{ trashed_at: string | null }>(db, "SELECT trashed_at FROM page WHERE id = ?", (r) => r[0]?.trashed_at != null, [B]);
    expect(Number.isNaN(Date.parse(row!.trashed_at!))).toBe(false);
  });

  it("syncs a member's workspace of more than 1,000 pages, with its shares: a workspace costs one parameter result", async () => {
    // PowerSync gives a person nothing at all past 1,000 parameter-query results (PSYNC_S2305). A stream filtered
    // through a join on the page table counted one per page, so before migration 0013 this member got no rows.
    const big = id("wbig");
    const reader = await account("rita");
    const sharer = await account("sid");
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Big')", [big]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'guest')", [big, reader, sharer]);
    await pool.query(
      `INSERT INTO app.page (id, workspace_id, title, sort_key) SELECT $1 || '_' || n, $1, 'Page ' || n, 'a' || lpad(n::text, 4, '0') FROM generate_series(1, 1100) n`,
      [big],
    );
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [`${big}_1100`, sharer]);
    try {
      const db = await device(reader);
      await until(db, "SELECT id FROM page_share", has(`${sharer}:${big}_1100`));
      expect((await db.getAll<{ n: number }>("SELECT count(*) AS n FROM page WHERE workspace_id = ?", [big]))[0]!.n).toBe(1100);
      expect(await ids(db, "workspace")).toEqual([big]);
    } finally {
      await pool.query("DELETE FROM app.workspace WHERE id = $1", [big]);
    }
  });

  it("syncs a workspace of more than 1,000 members, with their names, to a member and to a guest, who sees no other guest", async () => {
    // Names reached a workspace through a join on memberships, one parameter result per member, so before migration
    // 0014 everyone in a workspace this size got nothing (PSYNC_S2305).
    const crowd = id("wcrowd");
    const [mona, gil, gwen] = [await account("mona"), await account("gil"), await account("gwen")];
    const many = `${crowd}_u`;
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Crowd')", [crowd]);
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") SELECT $1 || n, '', $1 || n || '@example.test', true FROM generate_series(1, 1100) n`, [many]);
    await pool.query("INSERT INTO app.profile (user_id, name) SELECT $1 || n, 'Person ' || n FROM generate_series(1, 1100) n", [many]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) SELECT $1, $2 || n, 'member' FROM generate_series(1, 1100) n", [crowd, many]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'guest'), ($1, $4, 'guest')", [crowd, mona, gil, gwen]);
    try {
      const [asMember, asGuest] = [await device(mona), await device(gil)];
      const names = (db: AbstractPowerSyncDatabase) => db.getAll<{ id: string; name: string }>("SELECT id, name FROM profile WHERE id LIKE ? ORDER BY id", [`${many}%`]);
      // Each also holds their own profile, from their own rows.
      await until(asMember, "SELECT id FROM profile", (r) => r.length === 1100 + 3);
      await until(asGuest, "SELECT id FROM profile", (r) => r.length === 1100 + 2);
      expect((await names(asMember)).find((r) => r.id === `${many}1100`)?.name).toBe("Person 1100");
      expect(await names(asGuest)).toEqual(await names(asMember));
      expect(await ids(asGuest, "profile")).toContain(mona);
      expect(await ids(asGuest, "profile")).not.toContain(gwen);
      expect(await ids(asMember, "profile")).toEqual(expect.arrayContaining([gil, gwen]));
    } finally {
      await pool.query("DELETE FROM app.workspace WHERE id = $1", [crowd]);
      await pool.query(`DELETE FROM auth."user" WHERE id LIKE $1`, [`${many}%`]);
    }
  });
});
