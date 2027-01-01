import { MAX_RELATIONS_PER_GUEST } from "@workspace/access";
import { createHash } from "node:crypto";
import { ACCESS_CHANNEL, parseNotice } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startRedemption } from "../accounts.ts";
import { createInvite } from "../invites.ts";
import { lockWorkspaces } from "../upload/store.ts";
import { InviteError } from "../invites.ts";
import {
  accountPlan,
  deleteAccount,
  deletedAt,
  deleteWorkspace,
  DeletionRefusal,
  isDeleted,
  operatorDeleteWorkspace,
  purgeDeletedWorkspaces,
  restoreWorkspace,
  WORKSPACE_KEEP_DAYS,
} from "./deletion.ts";

/** How Better Auth stores a verification identifier: SHA-256, base64url. Computed here apart from the code under test. */
const stored = (identifier: string) => createHash("sha256").update(identifier).digest("base64url");

/**
 * Deleting a workspace and an account (M7 PR 4; decision 0092), against a real database: the rows are seeded straight
 * into the tables, as the upload tests cover how they are made.
 */

const db = await testDatabase();
const pool = db.pool;
let listener: pg.PoolClient;
const heard: string[] = [];
beforeAll(async () => {
  listener = await pool.connect();
  listener.on("notification", (n) => heard.push(n.payload ?? ""));
  await listener.query(`LISTEN ${ACCESS_CHANNEL}`);
});
afterAll(async () => {
  listener.release();
  await db.drop();
});

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const DAY = 24 * 60 * 60 * 1000;

async function workspace(name?: string): Promise<string> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [ws, name ?? `Team ${ws}`]);
  return ws;
}
async function account(): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $1)", [user]);
  return user;
}
async function member(ws: string, role: "owner" | "admin" | "member" | "guest" = "member", options: { removed?: boolean; joinedDaysAgo?: number } = {}): Promise<string> {
  const user = await account();
  await join(ws, user, role, options);
  return user;
}
async function join(ws: string, user: string, role: string, { removed = false, joinedDaysAgo = 0 }: { removed?: boolean; joinedDaysAgo?: number } = {}): Promise<void> {
  await pool.query(
    "INSERT INTO app.workspace_member (workspace_id, user_id, role, created_at, removed_at) VALUES ($1, $2, $3, now() - make_interval(days => $4), CASE WHEN $5 THEN now() END)",
    [ws, user, role, joinedDaysAgo, removed],
  );
}
async function page(ws: string, creator: string | null, scope: "workspace" | "private" = "workspace", kind?: "database"): Promise<string> {
  const p = id("p");
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, scope, owner_id, created_by, kind) VALUES ($1, $2, 'a', $3, $4, $5, COALESCE($6, 'page'))", [
    p,
    ws,
    scope,
    scope === "private" ? creator : null,
    creator,
    kind ?? null,
  ]);
  return p;
}
async function link(ws: string, pageId: string, by: string, revoked = false): Promise<string> {
  const l = id("l");
  await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by, revoked_at) VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END)", [l, pageId, ws, by, revoked]);
  return l;
}
async function share(pageId: string, user: string): Promise<void> {
  await pool.query("INSERT INTO app.page_share (page_id, user_id, level, workspace_id) SELECT $1, $2, 'view', workspace_id FROM app.page WHERE id = $1", [pageId, user]);
}
async function token(ws: string, user: string): Promise<string> {
  const t = `tok_${id("t").padEnd(16, "x")}`;
  await pool.query("INSERT INTO app.api_token (id, workspace_id, user_id, name, level, hash, prefix) VALUES ($1, $2, $3, 'cli', 'read', sha256(convert_to($1, 'UTF8')), 'fw_abcdef')", [t, ws, user]);
  return t;
}
const removal = async (ws: string, user: string) =>
  (await pool.query<{ removed: boolean; reason: string | null }>("SELECT removed_at IS NOT NULL AS removed, removed_reason AS reason FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2", [ws, user]))
    .rows[0];
const guestRows = async (user: string) => (await pool.query<{ page_id: string }>("SELECT page_id FROM app.guest_page WHERE user_id = $1 ORDER BY page_id", [user])).rows.map((r) => r.page_id);
const count = async (sql: string, values: unknown[]) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) x`, values)).rows[0]!.n;
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
/** Deleted `days` ago, as the purge reads it. */
const backdate = (ws: string, days: number) => pool.query("UPDATE app.workspace SET deleted_at = now() - make_interval(days => $2) WHERE id = $1", [ws, days]);
async function refusal(work: Promise<unknown>): Promise<DeletionRefusal> {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DeletionRefusal);
  return error as DeletionRefusal;
}
/** Seeds a guest who sees a shared page, through the upload path's own rebuild. */
async function guestOn(ws: string, pageId: string): Promise<string> {
  const guest = await member(ws, "guest");
  await share(pageId, guest);
  const { refreshGuestRows } = await import("../upload/guests.ts");
  const client = await pool.connect();
  try {
    await refreshGuestRows(client, ws, [pageId]);
  } finally {
    client.release();
  }
  expect(await guestRows(guest)).toEqual([pageId]);
  return guest;
}

describe("positive", () => {
  it("deletes a workspace for everyone at once: memberships removed with the reason, guests' rows, invites and tokens gone, devices told", async () => {
    const ws = await workspace("Acme");
    const owner = await member(ws, "owner");
    const other = await member(ws, "admin");
    const left = await member(ws, "member", { removed: true });
    const shared = await page(ws, owner);
    const guest = await guestOn(ws, shared);
    const invite = await createInvite(pool, ws, { role: "member" });
    const tok = await token(ws, other);
    heard.length = 0;

    expect(await deleteWorkspace(pool, ws, owner, "Acme")).toEqual([owner, other, guest].sort());
    await settle();

    for (const user of [owner, other, guest]) expect(await removal(ws, user)).toEqual({ removed: true, reason: "workspace_deleted" });
    // Removed before, so not the deletion's to bring back.
    expect(await removal(ws, left)).toEqual({ removed: true, reason: null });
    expect(await guestRows(guest)).toEqual([]);
    expect((await pool.query("SELECT revoked_at IS NOT NULL AS r FROM app.invite WHERE id = $1", [invite.id])).rows[0]).toEqual({ r: true });
    expect((await pool.query("SELECT revoked_at IS NOT NULL AS r FROM app.api_token WHERE id = $1", [tok])).rows[0]).toEqual({ r: true });
    const row = (await pool.query<{ deleted_by: string }>("SELECT deleted_by FROM app.workspace WHERE id = $1", [ws])).rows[0]!;
    expect(row.deleted_by).toBe(owner);
    expect(await isDeleted(pool, ws)).toBe(true);
    // Its pages stay, unseen, for the undo.
    expect(await count("SELECT 1 FROM app.page WHERE workspace_id = $1", [ws])).toBe(1);
    expect(heard.map((p) => parseNotice(p))).toEqual(expect.arrayContaining([{ workspace: ws }, expect.objectContaining({ users: expect.arrayContaining([owner, other, guest]) })]));
  });

  it("compares the typed name after trimming it", async () => {
    const ws = await workspace("Design team");
    const owner = await member(ws, "owner");
    await deleteWorkspace(pool, ws, owner, "  Design team\n");
    expect(await isDeleted(pool, ws)).toBe(true);
  });

  it("undoes a deletion: the deletion's memberships come back, guests see their pages again, nothing else returns", async () => {
    const ws = await workspace("Undo");
    const owner = await member(ws, "owner");
    const left = await member(ws, "member", { removed: true });
    const shared = await page(ws, owner);
    const guest = await guestOn(ws, shared);
    const invite = await createInvite(pool, ws, { role: "member" });
    await deleteWorkspace(pool, ws, owner, "Undo");
    heard.length = 0;

    const restored = await restoreWorkspace(pool, ws);
    await settle();

    expect(restored.members).toBe(2);
    expect(restored.deletedAt).toBeInstanceOf(Date);
    expect(await removal(ws, owner)).toEqual({ removed: false, reason: null });
    expect(await removal(ws, guest)).toEqual({ removed: false, reason: null });
    expect(await removal(ws, left)).toEqual({ removed: true, reason: null });
    expect(await guestRows(guest)).toEqual([shared]);
    expect(await deletedAt(pool, ws)).toBeNull();
    expect((await pool.query("SELECT revoked_at IS NOT NULL AS r FROM app.invite WHERE id = $1", [invite.id])).rows[0]).toEqual({ r: true });
    expect(heard.map((p) => parseNotice(p))).toEqual(expect.arrayContaining([{ workspace: ws }]));
  });

  it(`purges a workspace deleted over ${WORKSPACE_KEEP_DAYS} days ago with everything under it, and keeps managed AI's ledger`, async () => {
    const ws = await workspace();
    const owner = await member(ws, "owner");
    const p = await page(ws, owner);
    await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, '\\x00')", [p]);
    const billed = await pool.query<{ id: string }>("INSERT INTO app.ai_billed (workspace_id, customer_id, month, kind, micros, cents) VALUES ($1, 'cus_purge', '2026-11-01', 'waived', 10, 0) RETURNING id::text", [ws]);
    await pool.query(
      "INSERT INTO app.ai_usage (workspace_id, user_id, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at, payer, billed_id) VALUES ($1, $2, '2026-11-01', 'inline', 'managed', 'm', 'charged', 10, 10, now(), 'customer', $3)",
      [ws, owner, billed.rows[0]!.id],
    );
    await deleteWorkspace(pool, ws, owner, `Team ${ws}`);
    await backdate(ws, WORKSPACE_KEEP_DAYS + 1);

    const result = await purgeDeletedWorkspaces(pool);

    expect(result.purged).toContain(ws);
    expect(await count("SELECT 1 FROM app.workspace WHERE id = $1", [ws])).toBe(0);
    expect(await count("SELECT 1 FROM app.page WHERE id = $1", [p])).toBe(0);
    expect(await count("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [p])).toBe(0);
    expect(await count("SELECT 1 FROM app.workspace_member WHERE workspace_id = $1", [ws])).toBe(0);
    expect((await pool.query("SELECT workspace_id FROM app.ai_billed WHERE id = $1", [billed.rows[0]!.id])).rows).toEqual([{ workspace_id: null }]);
  });

  it("deletes an account: links pass to the longest-standing owner, what it wrote stays without it, what only it had goes", async () => {
    const ws = await workspace();
    const leaving = await member(ws, "owner", { joinedDaysAgo: 1 });
    const firstOwner = await member(ws, "owner", { joinedDaysAgo: 30 });
    await member(ws, "owner", { joinedDaysAgo: 10 });
    await member(ws, "admin", { joinedDaysAgo: 60 });
    const doc = await page(ws, leaving);
    const mine = await page(ws, leaving, "private");
    const live = await link(ws, doc, leaving);
    const revoked = await link(ws, doc, leaving, true);
    await pool.query("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, created_by, resolved_at, resolved_by) VALUES ('t_acc', $1, $2, 'workspace', 'b1', $3, now(), $3)", [doc, ws, leaving]);
    await pool.query("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) VALUES ('c_acc', 't_acc', $1, $2, 'workspace', $3, '{\"type\":\"doc\"}')", [doc, ws, leaving]);
    const db = await page(ws, leaving, "workspace", "database");
    await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('prop_acc', $1, $2, 'workspace', 'a', '{}')", [db, ws]);
    await pool.query("INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev) VALUES ('i:acc', $1, 'prop_acc', $2, '1', 1, 0)", [ws, leaving]);
    await pool.query(`INSERT INTO auth.session (id, "expiresAt", token, "updatedAt", "userId") VALUES ($1, now() + interval '1 day', $1, now(), $2)`, [id("s"), leaving]);
    // Stored as Better Auth stores it (`verification.storeIdentifier: "hashed"`), not as the plain address.
    await pool.query(`INSERT INTO auth.verification (id, identifier, value, "expiresAt") VALUES ($1, $2, 'x', now() + interval '5 minutes')`, [id("v"), stored(`sign-in-otp-${leaving}@example.test`)]);
    await pool.query(`INSERT INTO auth.verification (id, identifier, value, "expiresAt") VALUES ($1, $2, 'x', now() + interval '5 minutes')`, [id("v"), stored(`sign-in-otp-${firstOwner}@example.test`)]);
    heard.length = 0;

    expect(await deleteAccount(pool, leaving)).toEqual([]);
    await settle();

    expect((await pool.query("SELECT created_by, revoked_at IS NOT NULL AS revoked FROM app.page_link WHERE id = ANY($1) ORDER BY revoked", [[live, revoked]])).rows).toEqual([
      { created_by: firstOwner, revoked: false },
      { created_by: firstOwner, revoked: true },
    ]);
    expect((await pool.query("SELECT created_by FROM app.page WHERE id = $1", [doc])).rows).toEqual([{ created_by: null }]);
    expect(await count("SELECT 1 FROM app.page WHERE id = $1", [mine])).toBe(0);
    expect((await pool.query("SELECT author_id FROM app.comment WHERE id = 'c_acc'")).rows).toEqual([{ author_id: null }]);
    expect((await pool.query("SELECT created_by, resolved_by FROM app.comment_thread WHERE id = 't_acc'")).rows).toEqual([{ created_by: null, resolved_by: null }]);
    expect((await pool.query("SELECT author_id FROM app.property_conflicts WHERE id = 'i:acc'")).rows).toEqual([{ author_id: null }]);
    expect(await count(`SELECT 1 FROM auth.session WHERE "userId" = $1`, [leaving])).toBe(0);
    expect(await count("SELECT 1 FROM auth.verification WHERE identifier = $1", [stored(`sign-in-otp-${leaving}@example.test`)])).toBe(0);
    expect(await count("SELECT 1 FROM auth.verification WHERE identifier = $1", [stored(`sign-in-otp-${firstOwner}@example.test`)])).toBe(1);
    expect(await count(`SELECT 1 FROM auth."user" WHERE id = $1`, [leaving])).toBe(0);
    expect(await count("SELECT 1 FROM app.workspace_member WHERE user_id = $1", [leaving])).toBe(0);
    expect(await isDeleted(pool, ws)).toBe(false);
    expect(heard.map((p) => parseNotice(p))).toEqual(expect.arrayContaining([{ users: [leaving] }, { pages: [doc] }]));
  });

  it("passes links to an admin where there is no owner, and deletes a workspace its owner is the only one left in", async () => {
    const m1 = await workspace();
    const leaving = await account();
    await join(m1, leaving, "member");
    const admin = await member(m1, "admin");
    const l = await link(m1, await page(m1, leaving), leaving);
    const alone = await workspace("Alone");
    await join(alone, leaving, "owner");
    await member(alone, "member", { removed: true });

    expect(await accountPlan(pool, leaving)).toEqual({ blockers: [], deletes: [{ id: alone, name: "Alone" }] });
    expect(await deleteAccount(pool, leaving)).toEqual([{ id: alone, name: "Alone" }]);

    expect((await pool.query("SELECT created_by FROM app.page_link WHERE id = $1", [l])).rows).toEqual([{ created_by: admin }]);
    expect(await isDeleted(pool, alone)).toBe(true);
    expect((await pool.query("SELECT deleted_by FROM app.workspace WHERE id = $1", [alone])).rows).toEqual([{ deleted_by: leaving }]);
    // The workspace from M1 with no owner is left as it was, for the operator.
    expect(await isDeleted(pool, m1)).toBe(false);
  });

  it("lets the operator delete a workspace with no owner, kept for the undo like any other", async () => {
    const ws = await workspace();
    const admin = await member(ws, "admin");
    expect(await operatorDeleteWorkspace(pool, ws)).toEqual([admin]);
    expect((await pool.query("SELECT deleted_by FROM app.workspace WHERE id = $1", [ws])).rows).toEqual([{ deleted_by: null }]);
    expect((await restoreWorkspace(pool, ws)).members).toBe(1);
  });
});

describe("negative", () => {
  it("refuses to restore a workspace that would take a guest past a limit, says so, and leaves it deleted", async () => {
    const ws = await workspace("Full");
    const owner = await member(ws, "owner");
    const shared = await page(ws, owner);
    const guest = await guestOn(ws, shared);
    const database = `${shared}_db`;
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, kind, title, sort_key) VALUES ($1, $2, $3, 'database', 'D', 'a')", [database, ws, shared]);
    await deleteWorkspace(pool, ws, owner, "Full");
    // As if the guest had reached the limit elsewhere: here, one database takes them past it.
    await pool.query(
      `INSERT INTO app.database_property (id, database_id, workspace_id, position, property)
       SELECT x.id, $1, $2, 'a', jsonb_build_object('id', x.id, 'name', 'R' || g, 'type', 'relation', 'targetDatabaseId', $1::text) FROM generate_series(1, $3::int) g, LATERAL (SELECT rpad('p_' || $1 || '_' || g, 22, '_') AS id) x`,
      [database, ws, MAX_RELATIONS_PER_GUEST + 1],
    );
    const error = await refusal(restoreWorkspace(pool, ws));
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain(`a guest would see ${MAX_RELATIONS_PER_GUEST + 1} relations between databases`);
    expect(await isDeleted(pool, ws)).toBe(true);
    expect(await removal(ws, owner)).toEqual({ removed: true, reason: "workspace_deleted" });
    expect(await guestRows(guest)).toEqual([]);
  });

  it("refuses anyone but an owner, a wrong name, and a workspace that isn't there, changing nothing", async () => {
    const ws = await workspace("Kept");
    const owner = await member(ws, "owner");
    const admin = await member(ws, "admin");
    const outsider = await account();
    const removed = await member(ws, "owner", { removed: true });

    expect((await refusal(deleteWorkspace(pool, ws, admin, "Kept"))).statusCode).toBe(403);
    expect((await refusal(deleteWorkspace(pool, ws, outsider, "Kept"))).statusCode).toBe(404);
    expect((await refusal(deleteWorkspace(pool, ws, removed, "Kept"))).statusCode).toBe(404);
    expect((await refusal(deleteWorkspace(pool, ws, owner, "kept"))).statusCode).toBe(400);
    expect((await refusal(deleteWorkspace(pool, ws, owner, ""))).statusCode).toBe(400);
    expect((await refusal(deleteWorkspace(pool, "w_none", owner, "Kept"))).statusCode).toBe(404);

    expect(await isDeleted(pool, ws)).toBe(false);
    expect(await removal(ws, owner)).toEqual({ removed: false, reason: null });
  });

  it("refuses to delete a workspace twice, and to undo one that isn't deleted or was purged", async () => {
    const ws = await workspace("Twice");
    const owner = await member(ws, "owner");
    expect((await refusal(restoreWorkspace(pool, ws))).statusCode).toBe(409);
    await deleteWorkspace(pool, ws, owner, "Twice");
    expect((await refusal(deleteWorkspace(pool, ws, owner, "Twice"))).statusCode).toBe(404);
    expect((await refusal(operatorDeleteWorkspace(pool, ws))).statusCode).toBe(409);
    expect((await refusal(operatorDeleteWorkspace(pool, "w_none"))).statusCode).toBe(404);
    await backdate(ws, WORKSPACE_KEEP_DAYS + 1);
    await purgeDeletedWorkspaces(pool);
    expect((await refusal(restoreWorkspace(pool, ws))).statusCode).toBe(404);
  });

  it("refuses an invite to a deleted workspace, even one made after the deletion", async () => {
    const ws = await workspace();
    const owner = await member(ws, "owner");
    const before = await createInvite(pool, ws, { role: "member" });
    await deleteWorkspace(pool, ws, owner, `Team ${ws}`);
    const after = await createInvite(pool, ws, { role: "member" });
    for (const invite of [before, after]) await expect(startRedemption(pool, invite.secret)).rejects.toBeInstanceOf(InviteError);
  });

  it("holds a purge back while the subscription is live or managed AI isn't billed, and leaves workspaces not yet due", async () => {
    const live = await workspace();
    const unbilled = await workspace();
    const recent = await workspace();
    for (const ws of [live, unbilled, recent]) await deleteWorkspace(pool, ws, await member(ws, "owner"), `Team ${ws}`);
    await pool.query(
      "INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status, subscription_id) VALUES ($1, 'team', 'stripe', 'active', 'sub_live') ON CONFLICT (workspace_id) DO UPDATE SET plan = 'team', source = 'stripe', stripe_status = 'active', subscription_id = 'sub_live', comped_until = NULL",
      [live],
    );
    await pool.query(
      "INSERT INTO app.ai_usage (workspace_id, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at, payer) VALUES ($1, '2026-11-01', 'inline', 'managed', 'm', 'charged', 10, 10, now(), 'customer')",
      [unbilled],
    );
    await backdate(live, WORKSPACE_KEEP_DAYS + 1);
    await backdate(unbilled, WORKSPACE_KEEP_DAYS + 1);
    await backdate(recent, WORKSPACE_KEEP_DAYS - 1);

    const result = await purgeDeletedWorkspaces(pool);

    expect(result.waiting).toEqual(expect.arrayContaining([live, unbilled]));
    expect(result.purged).not.toContain(recent);
    for (const ws of [live, unbilled, recent]) expect(await isDeleted(pool, ws)).toBe(true);
  });

  it("refuses to delete the only owner of a workspace others are in, guests included, and changes nothing", async () => {
    const ws = await workspace("Busy");
    const owner = await member(ws, "owner");
    await member(ws, "guest");
    const alone = await workspace("Solo");
    await join(alone, owner, "owner");
    const l = await link(ws, await page(ws, owner), owner);

    expect(await accountPlan(pool, owner)).toEqual({ blockers: [{ id: ws, name: "Busy" }], deletes: [{ id: alone, name: "Solo" }] });
    const error = await refusal(deleteAccount(pool, owner));
    expect(error.statusCode).toBe(409);
    expect(error.message).toContain('"Busy"');

    // The whole deletion rolled back: the other workspace wasn't deleted either.
    expect(await isDeleted(pool, alone)).toBe(false);
    expect(await count(`SELECT 1 FROM auth."user" WHERE id = $1`, [owner])).toBe(1);
    expect((await pool.query("SELECT created_by FROM app.page_link WHERE id = $1", [l])).rows).toEqual([{ created_by: owner }]);
  });

  it("refuses an account that doesn't exist", async () => {
    expect((await refusal(deleteAccount(pool, "u_nobody"))).statusCode).toBe(404);
  });

  it("won't let a membership keep the deletion's reason once it's back", async () => {
    const ws = await workspace();
    const owner = await member(ws, "owner");
    await deleteWorkspace(pool, ws, owner, `Team ${ws}`);
    await expect(pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE workspace_id = $1", [ws])).rejects.toThrow(/workspace_member_reason/);
    await expect(pool.query("UPDATE app.workspace_member SET removed_reason = 'other' WHERE workspace_id = $1", [ws])).rejects.toThrow(/check/);
  });
});

describe("edge cases", () => {
  /**
   * Every table in `app` and `page_bodies`, read from the database, so one added later without its purge fails here:
   * each is purged with its workspace (a cascading `workspace_id`), through a parent that is, or is named below with why
   * a workspace's purge leaves it.
   */
  const THROUGH: Record<string, string> = {
    "app.attachment_shown": "app.attachment",
    "app.guest_comment": "app.guest_page",
    "app.guest_comment_thread": "app.guest_page",
    "app.import_file": "app.import_job",
    "app.import_made": "app.import_job",
    "app.import_row": "app.import_item",
    "app.invite_redemption": "app.invite",
    "app.oauth_grant_token": "app.api_token",
    "app.page_link_token": "app.page_link",
    "app.page_mention": "app.page",
    "app.page_text": "app.page",
    "app.page_words": "app.page_text",
    "page_bodies.page_body": "app.page",
    "page_bodies.page_author": "page_bodies.page_body",
    "page_bodies.page_history": "page_bodies.page_body",
    "page_bodies.page_update": "page_bodies.page_body",
  };
  const LEFT: Record<string, string> = {
    "app.workspace": "the workspace itself, which the purge deletes",
    "app.ai_billed": "managed AI's billing records outlive the workspace, without it (decision 0090)",
    "app.ai_month_total": "the server's totals a month, across workspaces",
    "app.api_call_count": "rate-limit counts, deleted after an hour",
    "app.code_request": "hashed addresses asking for codes, deleted after an hour",
    "app.link_preview_request": "a person's rate limit, deleted after an hour",
    "app.oauth_client": "registered apps, deleted once no token names them",
    "app.profile": "an account's name, which goes with the account",
    "app.stripe_event": "Stripe's events, deleted after 30 days",
    "app.write_ledger": "a device's upload results, by person, deleted after their days",
    "app.page_text_due": "search's queue: an id whose page is gone is dropped when read",
    "app.database_text_due": "search's queue: an id whose database is gone is dropped when read",
    "app.page_text_changed": "search's queue, emptied every second",
    "app.file_look": "when a workspace's files were looked for: a purged workspace's row is dropped as the server starts",
    "app.attachment_unused": "names a file and a moment, no person; a purged workspace's files are recorded too, and each row goes when the sweep deletes its file or a row uses it again (M7 PR 5)",
  };

  it("purges every table with its workspace, through a parent, or names why not", async () => {
    const { rows } = await pool.query<{ t: string; fks: Array<{ to: string; action: string; cols: string[] }> }>(
      `SELECT c.relnamespace::regnamespace::text || '.' || c.relname AS t,
              COALESCE((SELECT json_agg(json_build_object('to', k.confrelid::regclass::text, 'action', k.confdeltype::text,
                        'cols', (SELECT json_agg(attname) FROM pg_attribute WHERE attrelid = k.conrelid AND attnum = ANY(k.conkey))))
                 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f'), '[]') AS fks
         FROM pg_class c
        WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relnamespace::regnamespace::text IN ('app', 'page_bodies')`,
    );
    const tables = new Map(rows.map((r) => [r.t, r.fks]));
    const purged = (t: string, seen: string[] = []): boolean => {
      if (seen.includes(t)) return false;
      const fks = tables.get(t) ?? [];
      if (fks.some((k) => k.to === "app.workspace" && k.action === "c" && k.cols.includes("workspace_id"))) return true;
      const parent = THROUGH[t];
      return parent !== undefined && fks.some((k) => k.to === parent && k.action === "c") && purged(parent, [...seen, t]);
    };
    const unaccounted = [...tables.keys()].filter((t) => LEFT[t] === undefined && !purged(t)).sort();
    expect(unaccounted).toEqual([]);
    // The lists name only tables that exist, and none both purged and left.
    expect([...Object.keys(THROUGH), ...Object.keys(LEFT)].filter((t) => !tables.has(t))).toEqual([]);
    expect(Object.keys(LEFT).filter((t) => t !== "app.workspace" && purged(t))).toEqual([]);
  });

  it("puts a guest's copy of a deleted account's comment without its author too", async () => {
    const ws = await workspace();
    const owner = await member(ws, "owner");
    const writer = await member(ws, "member");
    const doc = await page(ws, owner);
    await pool.query("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, created_by) VALUES ('t_g', $1, $2, 'workspace', 'b1', $3)", [doc, ws, writer]);
    await pool.query("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) VALUES ('c_g', 't_g', $1, $2, 'workspace', $3, '{\"type\":\"doc\"}')", [doc, ws, writer]);
    const guest = await guestOn(ws, doc);
    expect((await pool.query("SELECT author_id FROM app.guest_comment WHERE user_id = $1", [guest])).rows).toEqual([{ author_id: writer }]);
    await deleteAccount(pool, writer);
    expect((await pool.query("SELECT author_id FROM app.guest_comment WHERE user_id = $1", [guest])).rows).toEqual([{ author_id: null }]);
    expect((await pool.query("SELECT created_by FROM app.guest_comment_thread WHERE user_id = $1", [guest])).rows).toEqual([{ created_by: null }]);
  });

  it("deletes a workspace whose only member is its owner, and one with nobody else ever in it, with no users to tell", async () => {
    const ws = await workspace("One");
    const owner = await member(ws, "owner");
    expect(await deleteWorkspace(pool, ws, owner, "One")).toEqual([owner]);
    const empty = await workspace();
    expect(await operatorDeleteWorkspace(pool, empty)).toEqual([]);
    // Nobody would come back, so only a forced undo brings it back.
    expect((await refusal(restoreWorkspace(pool, empty))).statusCode).toBe(409);
    expect(await isDeleted(pool, empty)).toBe(true);
    expect((await restoreWorkspace(pool, empty, { force: true })).members).toBe(0);
    expect(await isDeleted(pool, empty)).toBe(false);
  });

  it("lets one of two deletions at once win, and the other find nothing to delete", async () => {
    const ws = await workspace("Race");
    const [a, b] = [await member(ws, "owner"), await member(ws, "owner")];
    const results = await Promise.allSettled([deleteWorkspace(pool, ws, a, "Race"), deleteWorkspace(pool, ws, b, "Race")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((failed.reason as DeletionRefusal).statusCode).toBe(404);
  });

  it("keeps a workspace restored after the purge read its list, while it waited for the lock", async () => {
    const ws = await workspace();
    await deleteWorkspace(pool, ws, await member(ws, "owner"), `Team ${ws}`);
    await backdate(ws, WORKSPACE_KEEP_DAYS + 1);
    // Hold the workspace's lock, so the purge reads its list and then waits; undo the deletion meanwhile.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await lockWorkspaces(holder, [ws]);
      const running = purgeDeletedWorkspaces(pool);
      for (let i = 0; i < 200; i++) {
        const waiting = await count("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted", []);
        if (waiting > 0) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(await count("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted", [])).toBeGreaterThan(0);
      await holder.query("UPDATE app.workspace SET deleted_at = NULL, deleted_by = NULL WHERE id = $1", [ws]);
      await holder.query("COMMIT");
      const result = await running;
      expect(result.purged).not.toContain(ws);
      expect(result.waiting).not.toContain(ws);
      expect(await count("SELECT 1 FROM app.workspace WHERE id = $1", [ws])).toBe(1);
    } finally {
      holder.release();
    }
  });

  it("keeps a workspace restored before the purge, and a purge run twice does nothing more", async () => {
    const ws = await workspace();
    await deleteWorkspace(pool, ws, await member(ws, "owner"), `Team ${ws}`);
    await backdate(ws, WORKSPACE_KEEP_DAYS + 1);
    // Due a day from now by `now`: one exactly at the line isn't purged, one past it is.
    const at = (await pool.query<{ d: Date }>("SELECT deleted_at AS d FROM app.workspace WHERE id = $1", [ws])).rows[0]!.d;
    expect((await purgeDeletedWorkspaces(pool, new Date(at.getTime() + WORKSPACE_KEEP_DAYS * DAY))).purged).not.toContain(ws);
    await restoreWorkspace(pool, ws);
    expect((await purgeDeletedWorkspaces(pool)).purged).not.toContain(ws);
    expect(await isDeleted(pool, ws)).toBe(false);
    const again = await purgeDeletedWorkspaces(pool);
    expect(again.purged).not.toContain(ws);
  });

  it("deletes an account with no workspaces, and one whose links are in a deleted workspace with nobody to pass them to", async () => {
    const loner = await account();
    expect(await deleteAccount(pool, loner)).toEqual([]);

    const ws = await workspace();
    const owner = await member(ws, "owner");
    const other = await member(ws, "member");
    const l = await link(ws, await page(ws, other), other);
    await deleteWorkspace(pool, ws, owner, `Team ${ws}`);
    expect(await accountPlan(pool, other)).toEqual({ blockers: [], deletes: [] });
    await deleteAccount(pool, other);
    expect(await count("SELECT 1 FROM app.page_link WHERE id = $1", [l])).toBe(0);
    // The undo brings back the owner, not the deleted account.
    expect((await restoreWorkspace(pool, ws)).members).toBe(1);
  });

  it("doesn't pass links to the leaving owner's co-owner who was removed, nor to a guest", async () => {
    const ws = await workspace();
    const leaving = await member(ws, "owner");
    await member(ws, "owner", { removed: true, joinedDaysAgo: 100 });
    await member(ws, "guest", { joinedDaysAgo: 100 });
    const heir = await member(ws, "admin");
    const l = await link(ws, await page(ws, leaving), leaving);
    // The only owner, with others in it: blocked until the admin is made owner.
    expect((await refusal(deleteAccount(pool, leaving))).statusCode).toBe(409);
    await pool.query("UPDATE app.workspace_member SET role = 'owner' WHERE workspace_id = $1 AND user_id = $2", [ws, heir]);
    await deleteAccount(pool, leaving);
    expect((await pool.query("SELECT created_by FROM app.page_link WHERE id = $1", [l])).rows).toEqual([{ created_by: heir }]);
  });

  it("names a workspace with quotes and Unicode in the refusal as it is", async () => {
    const ws = await workspace("Équipe “Nord” 🚀");
    const owner = await member(ws, "owner");
    await member(ws, "member");
    expect((await refusal(deleteAccount(pool, owner))).message).toContain('"Équipe “Nord” 🚀"');
    await deleteWorkspace(pool, ws, owner, "Équipe “Nord” 🚀");
    expect(await isDeleted(pool, ws)).toBe(true);
  });
});
