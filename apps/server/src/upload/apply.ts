import {
  affectedPages,
  applyChange,
  authorize,
  guestRowId,
  guestRowsFor,
  guestUpdate,
  MAX_GUEST_ROWS_PER_CHANGE,
  pageAccess,
  roleOf,
  viewAfter,
  viewOf,
  visibleMembers,
  type AccessView,
  type Change,
  type Code,
  type GuestRow,
  type World,
} from "@workspace/access";
import type pg from "pg";
import { linkChanges, memberChange, namedLink, namedPage, namedWorkspace, Refusal, shareChanges, splitRowId, target, toChanges, workspaceChange } from "./changes.ts";
import type { Op, Upload } from "./parse.ts";
import { flush, guestRowsOf, guestTotals, linksTaken, loadWorld, lockWorkspaces, scopeOf } from "./store.ts";

/**
 * The write endpoint's core (docs/design/m2-sync.md, "Writes"; M2 PRs 8a and 8b), for pages, shares and memberships. One transaction per
 * request. Under the access locks of the workspaces the upload touches, each operation is checked and applied in
 * memory by `packages/access`, the same rules apps/sync uses, and the result is written back at the end (store.ts).
 * An operation that is refused leaves nothing behind, so it needs no savepoint: only what passed is written.
 *
 * Per operation, in order: the ledger (a retry returns the first result), the clock and expiry, a failed earlier
 * operation on the same row, then permission and the guest table's caps.
 */
export type Status = "applied" | "duplicate" | "expired" | "skipped:dependency" | `rejected:${Code | "clock" | "payload_mismatch"}`;
export type Result = { opId: string; status: Status; originalStatus?: Status; reason?: string };

/** Older operations are `expired`: the ledger keeps entries for LEDGER_DAYS, so nothing that old may be applied. */
export const MAX_AGE_MS = 30 * 86_400_000;
/** A client clock this far ahead of the server's is wrong, and its operations are refused rather than trusted. */
export const MAX_SKEW_MS = 5 * 60_000;

export type ApplyOptions = { now?: number };

/** What an upload did, for the route's logs and the query-count test. */
export type Applied = { results: Result[]; queries: number };

/** Counts queries on a client, so tests can hold the upload to a fixed number of round trips. */
function counting(client: pg.PoolClient): { db: pg.ClientBase; count: () => number } {
  let n = 0;
  const db = {
    query: (...args: Parameters<pg.ClientBase["query"]>) => {
      n++;
      return (client.query as (...a: unknown[]) => unknown)(...args);
    },
  } as unknown as pg.ClientBase;
  return { db, count: () => n };
}

/** Everything one upload changes in memory before it is written. */
class Working {
  world: World;
  view: AccessView;
  readonly before: World;
  readonly deleted = new Set<string>();
  readonly touched = new Set<string>();
  readonly recheck = new Set<string>();
  /** Guest rows as stored, and as they are now, for every page whose rows were looked at. */
  readonly guestBefore = new Map<string, GuestRow>();
  readonly guestAfter = new Map<string, GuestRow>();
  readonly loadedGuests = new Set<string>();
  readonly totals = new Map<string, number>();
  /** The token hashes of the links this upload makes, by link id. */
  readonly tokens = new Map<string, string>();
  guestWrites = 0;

  constructor(world: World) {
    this.world = world;
    this.before = world;
    this.view = viewOf(world);
  }
}

/** Saved so a refused operation can be undone in memory. */
type Mark = {
  world: World;
  view: AccessView;
  deleted: Set<string>;
  touched: Set<string>;
  recheck: Set<string>;
  guestAfter: Map<string, GuestRow>;
  totals: Map<string, number>;
  tokens: Map<string, string>;
  guestWrites: number;
};
const mark = (w: Working): Mark => ({
  world: w.world,
  view: w.view,
  deleted: new Set(w.deleted),
  touched: new Set(w.touched),
  recheck: new Set(w.recheck),
  guestAfter: new Map(w.guestAfter),
  totals: new Map(w.totals),
  tokens: new Map(w.tokens),
  guestWrites: w.guestWrites,
});
function undo(w: Working, m: Mark): void {
  w.world = m.world;
  w.view = m.view;
  for (const [set, saved] of [
    [w.deleted, m.deleted],
    [w.touched, m.touched],
    [w.recheck, m.recheck],
  ] as const) {
    set.clear();
    for (const id of saved) set.add(id);
  }
  w.guestAfter.clear();
  for (const [k, v] of m.guestAfter) w.guestAfter.set(k, v);
  w.totals.clear();
  for (const [k, v] of m.totals) w.totals.set(k, v);
  w.tokens.clear();
  for (const [k, v] of m.tokens) w.tokens.set(k, v);
  w.guestWrites = m.guestWrites;
}

const SUBTREE_CHANGES = new Set<Change["kind"]>(["trashPage", "restorePage", "movePage", "deletePage"]);

/** Applies one change in memory, or throws a Refusal. */
async function applyOne(db: pg.ClientBase, w: Working, actor: string, change: Change, stamp: string): Promise<void> {
  const verdict = authorize(w.view, actor, change);
  if (!verdict.ok) throw new Refusal(verdict.code, verdict.reason);
  const affected = affectedPages(w.view, change);
  const next = applyChange(w.world, actor, change, stamp, w.view);
  const nextView = viewAfter(w.view, next, change);
  for (const id of affected) w.touched.add(id);
  if (change.kind === "createPage") w.touched.add(change.page.id);
  if (change.kind === "deletePage") for (const id of affected) w.deleted.add(id);
  if (SUBTREE_CHANGES.has(change.kind)) for (const id of affected) w.recheck.add(id);

  // The guest table, for the pages the change affected. Rows are read once per page per upload, and only when
  // a guest could have one: there are shares in these workspaces, or rows stored for these pages.
  const unread = affected.filter((id) => !w.loadedGuests.has(id));
  if (unread.length > 0 && (next.shares.length > 0 || w.before.shares.length > 0)) {
    for (const row of await guestRowsOf(db, unread)) {
      w.guestBefore.set(guestRowId(row), row);
      w.guestAfter.set(guestRowId(row), row);
    }
  }
  for (const id of unread) w.loadedGuests.add(id);
  const ids = new Set(affected);
  const current = [...w.guestAfter.values()].filter((r) => ids.has(r.pageId));
  const desired = guestRowsFor(nextView, affected);
  if (current.length > 0 || desired.length > 0) {
    const users = [...new Set(desired.map((r) => r.userId))].filter((u) => !w.totals.has(u));
    if (users.length > 0) for (const [u, n] of await guestTotals(db, users)) w.totals.set(u, n);
    const plan = guestUpdate(current, desired, w.totals);
    if (!plan.ok) throw new Refusal(plan.code, plan.reason);
    // The cap is on what one transaction makes PowerSync replicate, so it counts across the whole upload.
    w.guestWrites += plan.put.length + plan.remove.length;
    if (w.guestWrites > MAX_GUEST_ROWS_PER_CHANGE) throw new Refusal("too_large", `this upload would update more than ${MAX_GUEST_ROWS_PER_CHANGE} guest rows; send it in parts`);
    for (const key of plan.remove) {
      w.guestAfter.delete(guestRowId(key));
      w.totals.set(key.userId, (w.totals.get(key.userId) ?? 0) - 1);
    }
    for (const row of plan.put) {
      if (!w.guestAfter.has(guestRowId(row))) w.totals.set(row.userId, (w.totals.get(row.userId) ?? 0) + 1);
      w.guestAfter.set(guestRowId(row), row);
    }
  }
  w.world = next;
  w.view = nextView;
}

/** The page, if the writer can see it: a page they can't see must look like one that doesn't exist. */
function visiblePage(w: Working, actor: string, pageId: string) {
  const page = w.view.page(pageId);
  return page !== undefined && pageAccess(w.view, actor, pageId) !== "none" ? page : undefined;
}

/**
 * The link, if the writer can see its page. No link is on a Private page (a move into Private needs its live links
 * revoked, and drops the revoked ones), so owners and admins see every link in their workspace this way.
 */
function visibleLink(w: Working, actor: string, linkId: string) {
  const link = w.view.link(linkId);
  return link !== undefined && pageAccess(w.view, actor, link.pageId) !== "none" ? link : undefined;
}

/** The changes an operation makes, from whichever table it writes. */
function changesOf(w: Working, actor: string, op: Op): Change[] {
  switch (op.table) {
    case "page":
    case "guest_page":
      return toChanges(actor, op, visiblePage(w, actor, target(actor, op).pageId));
    case "page_share":
      return shareChanges(op, visiblePage(w, actor, splitRowId(op.id)?.rest ?? "") !== undefined);
    case "workspace_member": {
      // A membership the writer doesn't see (a guest looking at another guest, or anyone outside the workspace) is
      // as unknown to them as one that doesn't exist, whatever the operation says.
      const key = splitRowId(op.id);
      const seen = key !== undefined && visibleMembers(w.view.members(key.rest), actor).some((m) => m.userId === key.userId);
      if (!seen) throw new Refusal("not_found", `member ${op.id} not found`);
      return [memberChange(op)];
    }
    case "page_link": {
      if (op.op !== "PUT") {
        const link = visibleLink(w, actor, op.id);
        return linkChanges(actor, op, link !== undefined, { revoked: link?.revoked ?? false }).changes;
      }
      const page = visiblePage(w, actor, typeof op.data["page_id"] === "string" ? op.data["page_id"] : "");
      const write = linkChanges(actor, op, page !== undefined, { pageWorkspace: page?.workspaceId });
      if (write.tokenHash !== undefined) w.tokens.set(op.id, write.tokenHash);
      return write.changes;
    }
    case "workspace":
      return [workspaceChange(op, roleOf(w.view, op.id, actor) !== undefined)];
  }
}

async function applyOp(db: pg.ClientBase, w: Working, actor: string, op: Op, taken: ReadonlySet<string>, links: LinksTaken, stamp: string): Promise<Result> {
  const saved = mark(w);
  try {
    const changes = changesOf(w, actor, op);
    for (const change of changes) {
      // An id in use where the writer can't see it, in a workspace this upload didn't load, is "not found" too.
      if (change.kind === "createPage" && taken.has(change.page.id) && !w.view.page(change.page.id) && !w.deleted.has(change.page.id)) {
        throw new Refusal("not_found", `page ${change.page.id} not found`);
      }
      if (change.kind === "createPage" && w.view.page(change.page.id) && pageAccess(w.view, actor, change.page.id) === "none") {
        throw new Refusal("not_found", `page ${change.page.id} not found`);
      }
      // A link id, or a token, in use anywhere: in this workspace authorize says so; elsewhere the writer can't know.
      if (change.kind === "createLink" && !w.view.link(change.id) && (links.ids.has(change.id) || links.hashes.has(w.tokens.get(change.id) ?? ""))) {
        throw new Refusal("invalid", `link ${change.id} can't be made with this id or token; make a new one`);
      }
      if (change.kind === "createLink" && [...w.tokens].some(([id, hash]) => id !== change.id && hash === w.tokens.get(change.id))) {
        throw new Refusal("invalid", `link ${change.id} can't be made with this id or token; make a new one`);
      }
      await applyOne(db, w, actor, change, stamp);
    }
    return { opId: op.opId, status: "applied" };
  } catch (error) {
    undo(w, saved);
    if (error instanceof Refusal) return { opId: op.opId, status: `rejected:${error.code}`, reason: error.message };
    throw error;
  }
}

/** Link ids and token hashes already stored, anywhere. */
type LinksTaken = { ids: ReadonlySet<string>; hashes: ReadonlySet<string> };

const rowKey = (op: Op) => `${op.table}\u0000${op.id}`;

/**
 * Applies an upload for a user. Always returns one result per operation; throws only for errors the client should
 * retry (the transaction rolls back, the ledger with it).
 */
export async function applyUpload(pool: pg.Pool, actor: string, upload: Upload, { now = Date.now() }: ApplyOptions = {}): Promise<Applied> {
  const client = await pool.connect();
  const { db, count } = counting(client);
  try {
    await db.query("BEGIN");
    const named = upload.ops.flatMap((op) => namedPage(op) ?? []);
    const created = upload.ops.flatMap((op) => {
      const workspace = namedWorkspace(op) ?? (op.op === "PUT" ? op.data["workspace_id"] : undefined);
      return typeof workspace === "string" ? [workspace] : [];
    });
    const { workspaces, taken } = await scopeOf(db, actor, named, created, upload.ops.flatMap((op) => namedLink(op) ?? []));
    await lockWorkspaces(db, workspaces);

    // The ledger: claim every operation at once. One already claimed is a retry, answered from the ledger.
    const opIds = upload.ops.map((o) => o.opId);
    const claimed = await db.query<{ op_id: string }>(
      `INSERT INTO app.write_ledger (user_id, install_id, op_id, hash, status)
       SELECT $1, $2, o, h, 'pending' FROM unnest($3::text[], $4::text[]) AS t(o, h)
       ON CONFLICT DO NOTHING RETURNING op_id`,
      [actor, upload.installId, opIds, upload.ops.map((o) => o.hash)],
    );
    const fresh = new Set(claimed.rows.map((r) => r.op_id));
    const prior = new Map<string, { hash: string; status: Status }>();
    if (fresh.size < opIds.length) {
      const { rows } = await db.query<{ op_id: string; hash: string; status: Status }>(
        "SELECT op_id, hash, status FROM app.write_ledger WHERE user_id = $1 AND install_id = $2 AND op_id = ANY($3)",
        [actor, upload.installId, opIds.filter((id) => !fresh.has(id))],
      );
      for (const r of rows) prior.set(r.op_id, r);
    }

    const w = new Working(await loadWorld(db, workspaces));
    // Only an upload that makes links reads which link ids and tokens are taken, so others keep their query count.
    const making = upload.ops.filter((op) => op.table === "page_link" && op.op === "PUT");
    const links: LinksTaken =
      making.length === 0 ? { ids: new Set(), hashes: new Set() } : await linksTaken(db, making.map((op) => op.id), making.flatMap((op) => (typeof op.data["token_hash"] === "string" ? [op.data["token_hash"]] : [])));
    const stamp = new Date(now).toISOString().replace("Z", "000Z");
    const failedRows = new Set<string>();
    const results: Result[] = [];
    for (const op of upload.ops) {
      if (!fresh.has(op.opId)) {
        const p = prior.get(op.opId)!;
        results.push(p.hash === op.hash ? { opId: op.opId, status: "duplicate", originalStatus: p.status } : { opId: op.opId, status: "rejected:payload_mismatch" });
        continue;
      }
      let result: Result;
      if (op.createdAt > now + MAX_SKEW_MS) result = { opId: op.opId, status: "rejected:clock", reason: "the device's clock is ahead of the server's" };
      else if (now - op.createdAt > MAX_AGE_MS) result = { opId: op.opId, status: "expired" };
      else if (failedRows.has(rowKey(op))) result = { opId: op.opId, status: "skipped:dependency" };
      else result = await applyOp(db, w, actor, op, taken, links, stamp);
      if (result.status !== "applied") failedRows.add(rowKey(op));
      results.push(result);
    }

    await flush(db, { before: w.before, after: w.world, deleted: w.deleted, touched: w.touched, guestBefore: w.guestBefore, guestAfter: w.guestAfter, recheck: w.recheck, tokens: w.tokens });
    const settled = results.filter((r) => fresh.has(r.opId));
    if (settled.length > 0) {
      await db.query(
        `UPDATE app.write_ledger l SET status = t.s FROM unnest($3::text[], $4::text[]) AS t(o, s)
         WHERE l.user_id = $1 AND l.install_id = $2 AND l.op_id = t.o`,
        [actor, upload.installId, settled.map((r) => r.opId), settled.map((r) => r.status)],
      );
    }
    await db.query("COMMIT");
    return { results, queries: count() };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Ledger entries are kept this long; nothing older than MAX_AGE_MS is applied, so a retry can't apply twice. */
export const LEDGER_DAYS = 90;

/** Deletes ledger entries older than LEDGER_DAYS, a batch at a time. Returns how many went. */
export async function pruneLedger(pool: pg.Pool, { batch = 10_000 } = {}): Promise<number> {
  let total = 0;
  for (;;) {
    const { rowCount } = await pool.query(
      `DELETE FROM app.write_ledger WHERE ctid IN (SELECT ctid FROM app.write_ledger WHERE created_at < now() - make_interval(days => $1) LIMIT $2)`,
      [LEDGER_DAYS, batch],
    );
    total += rowCount ?? 0;
    if ((rowCount ?? 0) < batch) return total;
  }
}

