import {
  NotRead,
  affectedPages,
  applyChange,
  authorize,
  guestRowId,
  guestRowsFor,
  guestUpdate,
  MAX_GUEST_ROWS_PER_CHANGE,
  pageAccess,
  roleOf,
  subtree,
  viewAfter,
  viewOf,
  visibleMembers,
  type AccessView,
  type Change,
  type Code,
  type GuestRow,
  type Role,
  type World,
} from "@workspace/access";
import { countsAsMember } from "@workspace/schema/plans";
import type pg from "pg";
import { planOf, seatRefusal, type WorkspacePlan } from "../plans/plans.ts";
import { linkChanges, memberChange, namedLink, namedPage, namedWorkspace, Refusal, shareChanges, splitRowId, target, toChanges, workspaceChanges } from "./changes.ts";
import { refreshGraphStatus } from "../graph-status.ts";
import { applyCommentOp, commentNames } from "./comments.ts";
import { applyDatabaseOp, databaseNames, MAX_ROWS, refuseRelationsAcross } from "./databases.ts";
import { applyFavoriteOp, starredPage } from "./favorites.ts";
import { applyNotificationOp, applySettingOp } from "./notifications.ts";
import { isCommentTable, isDatabaseTable, isNotificationTable, type CommentTable, type DatabaseTable, type FavoriteTable, type NotificationTable, type Op, type Table, type Upload } from "./parse.ts";

/** An operation on pages, shares, memberships, links or workspaces: everything `packages/access` decides. */
type PageOp = Op & { table: Exclude<Table, DatabaseTable | CommentTable | NotificationTable | FavoriteTable> };
import { databasesKey, databaseTotals, flush, guestRowsOf, guestTotals, linksTaken, loadPart, loadWorld, lockWorkspaces, relationsRefusal, scopeOf, type Part } from "./store.ts";
import { partOf } from "./part.ts";

/**
 * The write endpoint's core (docs/design/m2-sync.md, "Writes"; M2 PRs 8a and 8b), for pages, shares and memberships. One transaction per
 * request. Under the access locks of the workspaces the upload touches, each operation is checked and applied in
 * memory by `packages/access`, the same rules apps/sync uses, and the result is written back at the end (store.ts).
 * An operation that is refused leaves nothing behind, so it needs no savepoint: only what passed is written.
 *
 * Most uploads are decided from a few pages, and only those are read (part.ts, decision 0187). If one turns out to need
 * another, everything is undone to a savepoint and done again with every page read.
 *
 * Per operation, in order: the ledger (a retry returns the first result), the clock and expiry, a failed earlier
 * operation on the same row, then permission and the guest table's caps.
 */
export type Status = "applied" | "duplicate" | "conflict" | "expired" | "skipped:dependency" | `rejected:${Code | "clock" | "payload_mismatch"}`;
/** `rev`: a formula definition's revision after the write, or the server's current one after a conflict (formula-write-contract.md §3). */
export type Result = { opId: string; status: Status; originalStatus?: Status; reason?: string; rev?: number };

/** Older operations are `expired`: the ledger keeps entries for LEDGER_DAYS, so nothing that old may be applied. */
export const MAX_AGE_MS = 30 * 86_400_000;
/** A client clock this far ahead of the server's is wrong, and its operations are refused rather than trusted. */
export const MAX_SKEW_MS = 5 * 60_000;

/**
 * `within`: more work for the same transaction, run once every operation has been decided and written, before the
 * ledger records the results and the transaction commits. An import job (M4 PR 2) writes the bodies of the pages a
 * batch made this way, so a page never exists without its body. Throwing rolls everything back, the ledger included.
 * `quiet`: comments are written without telling anyone, as an import of an export writes them (decision 0119).
 * `first`: run under the workspaces' locks, with what is there before any operation; throwing rolls everything back. It
 * runs again when the pages it asks about weren't all read, so it only looks, and keeps what the last run found.
 * `forGood`: pages may be deleted (decision 0164). Only the trash's own route asks for that: a device's queue can hold a
 * change for weeks, and would delete a page restored and worked on since.
 */
export type ApplyOptions = { now?: number; first?: (view: AccessView) => void; within?: (db: pg.ClientBase, results: readonly Result[]) => Promise<void>; quiet?: boolean; forGood?: boolean };

/**
 * What an upload did, for the route's logs and the query-count test. `rowWrites`: operations applied to databases'
 * tables and rows, which the route counts toward a compaction after bulk writes (compaction.ts). `read`: the pages it
 * was decided from: those it needs, every one in its workspaces, or first the one and then the other.
 */
export type Applied = { results: Result[]; queries: number; rowWrites: number; read: "part" | "all" | "part, then all" };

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
  /** What Postgres holds: the loaded world, then what the last write-out left there. */
  before: World;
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
  /** Whether a database was deleted, or changed section, inside a page that was: formulas elsewhere may read it. */
  reshaped = false;
  /** Workspaces' plans, read once per upload when a member joins (M7 PR 1). */
  readonly plans = new Map<string, WorkspacePlan>();
  /** How many rows the databases that get new ones hold, where only some pages were read; null where all were. */
  readonly rows: Map<string, number> | null;

  constructor(world: World, rows: Map<string, number> | null = null) {
    this.rows = rows;
    this.world = world;
    this.before = world;
    this.view = viewOf(world);
  }
}

/**
 * Writes the page changes made so far, so a database operation that follows finds the pages it names in Postgres (M3
 * PR 2). An upload with no database operations writes once, at the end, as before.
 */
async function writeOut(db: pg.ClientBase, w: Working): Promise<void> {
  if (w.world === w.before) return;
  await flush(db, { before: w.before, after: w.world, deleted: w.deleted, touched: w.touched, guestBefore: w.guestBefore, guestAfter: w.guestAfter, recheck: w.recheck, tokens: w.tokens });
  w.before = w.world;
  for (const set of [w.deleted, w.touched, w.recheck]) set.clear();
  w.guestBefore.clear();
  for (const [k, v] of w.guestAfter) w.guestBefore.set(k, v);
}

/** How many rows a database holds, trashed ones and those this upload made included. */
function rowsIn(w: Working, databaseId: string): number {
  if (w.rows === null) return w.view.children(databaseId).length;
  const n = w.rows.get(databaseId);
  if (n === undefined) throw new NotRead("a database's rows were asked for that weren't counted");
  return n;
}

/** Saved so a refused operation can be undone in memory. */
type Mark = {
  world: World;
  view: AccessView;
  deleted: Set<string>;
  touched: Set<string>;
  recheck: Set<string>;
  guestBefore: Map<string, GuestRow>;
  guestAfter: Map<string, GuestRow>;
  loadedGuests: Set<string>;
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
  guestBefore: new Map(w.guestBefore),
  guestAfter: new Map(w.guestAfter),
  loadedGuests: new Set(w.loadedGuests),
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
    // With the guest rows the operation read: kept as read but gone from those to write, they would be deleted.
    [w.loadedGuests, m.loadedGuests],
  ] as const) {
    set.clear();
    for (const id of saved) set.add(id);
  }
  for (const [map, saved] of [
    [w.guestBefore, m.guestBefore],
    [w.guestAfter, m.guestAfter],
  ] as const) {
    map.clear();
    for (const [k, v] of saved) map.set(k, v);
  }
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
  // packages/access doesn't know relations: a change of section checks them here, against the rows as the upload has left them.
  if (change.kind === "movePage" && change.scope !== undefined && change.scope !== w.view.page(change.id)!.scope) {
    const databases = subtree(w.view, change.id).filter((id) => w.view.page(id)!.kind === "database");
    await refuseRelationsAcross(db, w.view, actor, w.view.page(change.id)!.workspaceId, databases, change.scope);
  }
  if (change.kind === "setRole" && change.role !== null) await seatFor(db, w, change.workspaceId, change.userId, change.role);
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
    // A page deleted by this change is gone from the next view; its kind is in the one before.
    const isDatabase = (id: string) => (nextView.page(id) ?? w.view.page(id))?.kind === "database";
    const plan = guestUpdate(current, desired, w.totals, databaseTotals(w.totals, isDatabase));
    if (!plan.ok) throw new Refusal(plan.code, plan.reason);
    // The cap is on what one transaction makes PowerSync replicate, so it counts across the whole upload.
    w.guestWrites += plan.put.length + plan.remove.length;
    if (w.guestWrites > MAX_GUEST_ROWS_PER_CHANGE) throw new Refusal("too_large", `this upload would update more than ${MAX_GUEST_ROWS_PER_CHANGE} guest rows; send it in parts`);
    // One just made too: a relation can name its id already, kept from a database deleted for good.
    const gaining = new Set(plan.put.filter((r) => !w.guestAfter.has(guestRowId(r)) && isDatabase(r.pageId)).map((r) => r.userId));
    const was = gaining.size === 0 ? w.guestAfter : new Map(w.guestAfter);
    const count = (key: string, by: number) => w.totals.set(key, (w.totals.get(key) ?? 0) + by);
    for (const key of plan.remove) {
      w.guestAfter.delete(guestRowId(key));
      count(key.userId, -1);
      if (isDatabase(key.pageId)) count(databasesKey(key.userId), -1);
    }
    for (const row of plan.put) {
      if (!w.guestAfter.has(guestRowId(row))) {
        count(row.userId, 1);
        if (isDatabase(row.pageId)) count(databasesKey(row.userId), 1);
      }
      w.guestAfter.set(guestRowId(row), row);
    }
    const refused = await relationsRefusal(db, [...gaining], w.guestBefore, was, w.guestAfter);
    if (refused !== null) throw new Refusal("too_large", refused);
  }
  if ((change.kind === "deletePage" || (change.kind === "movePage" && change.scope !== undefined)) && affected.some((id) => w.view.page(id)?.kind === "database")) w.reshaped = true;
  // Its rows no longer count toward the most their database may hold: read before the change, while they are there.
  if (w.rows !== null && change.kind === "deletePage") {
    for (const id of affected) {
      const parent = w.view.page(id)!.parentId;
      if (parent !== null && w.rows.has(parent)) w.rows.set(parent, w.rows.get(parent)! - 1);
    }
  }
  w.world = next;
  w.view = nextView;
  // Counted once nothing can refuse it any more: making a page is an operation's only change.
  if (w.rows !== null && change.kind === "createPage" && change.page.kind === "row") w.rows.set(change.page.parentId!, rowsIn(w, change.page.parentId!) + 1);
}

/** A page's own deletion, which the upload route never takes. */
const deletesPage = (op: Op): boolean => op.op === "DELETE" && (op.table === "page" || op.table === "guest_page");

/**
 * The plan's member cap (M7 PR 1; decision 0088), for a guest made a member or a removed member brought back. Counted
 * from the world as this upload has left it, under the workspace's lock, which every way of joining holds. `packages/
 * access` doesn't know plans, so a device that queued this offline learns of the cap only here.
 */
async function seatFor(db: pg.ClientBase, w: Working, workspaceId: string, userId: string, role: Role): Promise<void> {
  if (!countsAsMember(role) || countsAsMember(roleOf(w.view, workspaceId, userId))) return;
  let plan = w.plans.get(workspaceId);
  if (plan === undefined) w.plans.set(workspaceId, (plan = await planOf(db, workspaceId)));
  const members = w.view.members(workspaceId).filter((m) => !m.removed && countsAsMember(m.role)).length;
  const refused = seatRefusal(plan, members);
  if (refused !== null) throw new Refusal("too_large", refused);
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
function changesOf(w: Working, actor: string, op: PageOp): Change[] {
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
      return workspaceChanges(op, roleOf(w.view, op.id, actor) !== undefined);
  }
}

async function applyOp(db: pg.ClientBase, w: Working, actor: string, op: PageOp, taken: ReadonlySet<string>, links: LinksTaken, stamp: string): Promise<Result> {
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
      // A database's rows are its pages of kind row, trashed ones included: they come back with their values.
      if (change.kind === "createPage" && change.page.kind === "row" && change.page.parentId !== null && rowsIn(w, change.page.parentId) >= MAX_ROWS) {
        throw new Refusal("too_large", `a database has at most ${MAX_ROWS} rows`);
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

/** What this upload's earlier operations did, for a formula edit that continues one of them (`afterOpId`). */
type Earlier = Map<string, { status: Status; rev: number | null }>;

/**
 * Applies an operation on a database's tables in a savepoint, after writing out the page changes before it. A refusal
 * rolls back to the savepoint; so does a value Postgres refuses (classes 22 and 23), which is the writer's to fix.
 */
async function applyDatabase(db: pg.ClientBase, w: Working, actor: string, installId: string, op: Op & { table: DatabaseTable }, earlier: Earlier): Promise<Result> {
  await writeOut(db, w);
  await db.query("SAVEPOINT database_op");
  try {
    const outcome = await applyDatabaseOp({ db, actor, installId, view: w.view, earlier }, op);
    await db.query("RELEASE SAVEPOINT database_op");
    return { opId: op.opId, status: outcome.status, ...(outcome.rev === undefined ? {} : { rev: outcome.rev }) };
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT database_op");
    if (error instanceof Refusal) return { opId: op.opId, status: `rejected:${error.code}`, reason: error.message };
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^2[23]/.test(code)) return { opId: op.opId, status: "rejected:invalid", reason: (error as Error).message };
    throw error;
  }
}

/** Applies an operation on comments in a savepoint, after writing out the page changes before it, as for a database's. */
async function applyComment(db: pg.ClientBase, w: Working, actor: string, op: Op & { table: CommentTable }, quiet: boolean): Promise<Result> {
  await writeOut(db, w);
  await db.query("SAVEPOINT comment_op");
  try {
    await applyCommentOp({ db, actor, view: w.view, quiet }, op);
    await db.query("RELEASE SAVEPOINT comment_op");
    return { opId: op.opId, status: "applied" };
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT comment_op");
    if (error instanceof Refusal) return { opId: op.opId, status: `rejected:${error.code}`, reason: error.message };
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^2[23]/.test(code)) return { opId: op.opId, status: "rejected:invalid", reason: (error as Error).message };
    throw error;
  }
}

/** Marks one of the writer's own notifications, or writes what they chose about them: nothing it could leave half done, so no savepoint. */
async function applyNotification(db: pg.ClientBase, actor: string, op: Op): Promise<Result> {
  try {
    await (op.table === "notification" ? applyNotificationOp : applySettingOp)(db, actor, op);
    return { opId: op.opId, status: "applied" };
  } catch (error) {
    if (error instanceof Refusal) return { opId: op.opId, status: `rejected:${error.code}`, reason: error.message };
    throw error;
  }
}

/** Stars, moves or unstars a page for the writer, after writing out the page changes before it: the page may be one of them. */
async function applyFavorite(db: pg.ClientBase, w: Working, actor: string, op: Op): Promise<Result> {
  await writeOut(db, w);
  try {
    await applyFavoriteOp({ db, actor, view: w.view }, op);
    return { opId: op.opId, status: "applied" };
  } catch (error) {
    if (error instanceof Refusal) return { opId: op.opId, status: `rejected:${error.code}`, reason: error.message };
    throw error;
  }
}

/** Link ids and token hashes already stored, anywhere. */
type LinksTaken = { ids: ReadonlySet<string>; hashes: ReadonlySet<string> };

const rowKey = (op: Op) => `${op.table}\u0000${op.id}`;
/**
 * What an operation writes, so a later one that touches what an earlier one failed to write is skipped: a row, or
 * for a cell edit, each of its cells (decision 0046), so a refused cell doesn't hold back the row's other cells; for a
 * view, each part it changed (decision 0161).
 */
const keysOf = (op: Op): string[] => ((op.table === "row_values" || op.table === "database_view") && op.op === "PATCH" && op.props !== undefined ? op.props.map((p) => `${rowKey(op)}#${p}`) : [rowKey(op)]);
const touchesFailed = (op: Op, failed: ReadonlySet<string>): boolean => failed.has(rowKey(op)) || keysOf(op).some((k) => failed.has(k));

type Prior = { hash: string; status: Status; rev: number | null };
type Attempt = {
  actor: string;
  upload: Upload;
  workspaces: readonly string[];
  taken: ReadonlySet<string>;
  /** The operations this upload claimed, and what the ledger says of the others. */
  fresh: ReadonlySet<string>;
  prior: ReadonlyMap<string, Prior>;
  now: number;
  first?: (view: AccessView) => void;
  quiet: boolean;
  forGood: boolean;
  /** The pages to read, or null for all. */
  part: Part | null;
};

/**
 * Decides every operation, in order, and writes what passed. Everything it keeps in memory is made here, and everything
 * it writes is in the caller's transaction, so it can be undone and done again. Throws NotRead when `part` was too little.
 */
async function applyAll(db: pg.ClientBase, { actor, upload, workspaces, taken, fresh, prior, now, first, quiet, forGood, part }: Attempt): Promise<Result[]> {
  const loaded = part === null ? { world: await loadWorld(db, workspaces), rows: null } : await loadPart(db, workspaces, part);
  const w = new Working(loaded.world, loaded.rows);
  first?.(w.view);
  // Pages that were databases before this upload: trashing, moving or deleting one changes formulas' graph status.
  const databasePages = new Set(upload.ops.flatMap((op) => namedPage(op) ?? []).filter((id) => w.view.page(id)?.kind === "database"));
  // Only an upload that makes links reads which link ids and tokens are taken, so others keep their query count.
  const making = upload.ops.filter((op) => op.table === "page_link" && op.op === "PUT");
  const links: LinksTaken =
    making.length === 0 ? { ids: new Set(), hashes: new Set() } : await linksTaken(db, making.map((op) => op.id), making.flatMap((op) => (typeof op.data["token_hash"] === "string" ? [op.data["token_hash"]] : [])));
  const stamp = new Date(now).toISOString().replace("Z", "000Z");
  const failedRows = new Set<string>();
  const results: Result[] = [];
  const earlier: Earlier = new Map();
  for (const op of upload.ops) {
    if (!fresh.has(op.opId)) {
      const p = prior.get(op.opId)!;
      results.push(
        p.hash === op.hash
          ? { opId: op.opId, status: "duplicate", originalStatus: p.status, ...(p.rev === null ? {} : { rev: p.rev }) }
          : { opId: op.opId, status: "rejected:payload_mismatch" },
      );
      continue;
    }
    let result: Result;
    if (op.createdAt > now + MAX_SKEW_MS) result = { opId: op.opId, status: "rejected:clock", reason: "the device's clock is ahead of the server's" };
    else if (now - op.createdAt > MAX_AGE_MS) result = { opId: op.opId, status: "expired" };
    else if (touchesFailed(op, failedRows)) result = { opId: op.opId, status: "skipped:dependency" };
    else if (!forGood && deletesPage(op)) result = { opId: op.opId, status: "rejected:forbidden", reason: "pages are deleted for good from the trash, while online" };
    else if (isDatabaseTable(op.table)) result = await applyDatabase(db, w, actor, upload.installId, op as Op & { table: DatabaseTable }, earlier);
    else if (isCommentTable(op.table)) result = await applyComment(db, w, actor, op as Op & { table: CommentTable }, quiet);
    else if (isNotificationTable(op.table)) result = await applyNotification(db, actor, op);
    else if (op.table === "favorite") result = await applyFavorite(db, w, actor, op);
    else result = await applyOp(db, w, actor, op as PageOp, taken, links, stamp);
    // A conflict is settled: the losing source is kept for its author, and later writes go ahead.
    if (result.status !== "applied" && result.status !== "conflict") for (const k of keysOf(op)) failedRows.add(k);
    earlier.set(op.opId, { status: result.status, rev: result.rev ?? null });
    results.push(result);
  }

  await writeOut(db, w);
  // Formulas' graph status follows every change to a property, a definition or a database page (decision 0053).
  const reshapes = (op: Op) =>
    op.table === "database_property" || op.table === "formula_definition" || ((op.table === "page" || op.table === "guest_page") && (op.data["kind"] === "database" || databasePages.has(namedPage(op) ?? "")));
  if (w.reshaped || upload.ops.some((op, i) => (results[i]!.status === "applied" || results[i]!.status === "conflict") && reshapes(op))) await refreshGraphStatus(db, workspaces);
  return results;
}

/**
 * Applies an upload for a user. Always returns one result per operation; throws only for errors the client should
 * retry (the transaction rolls back, the ledger with it).
 */
export async function applyUpload(pool: pg.Pool, actor: string, upload: Upload, { now = Date.now(), first, within, quiet = false, forGood = false }: ApplyOptions = {}): Promise<Applied> {
  const client = await pool.connect();
  const { db, count } = counting(client);
  try {
    await db.query("BEGIN");
    const databaseOps: Array<{ pages: string[]; rows: Array<[DatabaseTable | CommentTable, string]> }> = [...upload.ops.filter((op) => isDatabaseTable(op.table)).map(databaseNames), ...upload.ops.filter((op) => isCommentTable(op.table)).map(commentNames)];
    const named = [...upload.ops.flatMap((op) => namedPage(op) ?? starredPage(actor, op)), ...databaseOps.flatMap((n) => n.pages)];
    const created = upload.ops.flatMap((op) => {
      const workspace = namedWorkspace(op) ?? (op.op === "PUT" ? op.data["workspace_id"] : undefined);
      return typeof workspace === "string" ? [workspace] : [];
    });
    const { workspaces, taken } = await scopeOf(db, actor, named, created, upload.ops.flatMap((op) => namedLink(op) ?? []), databaseOps.flatMap((n) => n.rows));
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
    const prior = new Map<string, Prior>();
    if (fresh.size < opIds.length) {
      const { rows } = await db.query<{ op_id: string; hash: string; status: Status; rev: number | null }>(
        "SELECT op_id, hash, status, rev FROM app.write_ledger WHERE user_id = $1 AND install_id = $2 AND op_id = ANY($3)",
        [actor, upload.installId, opIds.filter((id) => !fresh.has(id))],
      );
      for (const r of rows) prior.set(r.op_id, r);
    }

    const attempt = (part: Part | null) => applyAll(db, { actor, upload, workspaces, taken, fresh, prior, now, quiet, forGood, part, ...(first === undefined ? {} : { first }) });
    const part = partOf(actor, upload);
    let read: Applied["read"] = part === null ? "all" : "part";
    let results: Result[];
    if (part === null) results = await attempt(null);
    else {
      // The operations claimed above stay claimed, and the locks held, whichever way it goes.
      await db.query("SAVEPOINT part_read");
      try {
        results = await attempt(part);
      } catch (error) {
        if (!(error instanceof NotRead)) throw error;
        // Slow, and right. Which operations asked for more is worth knowing; whose, or of what, isn't logged.
        console.warn(`server: an upload needed more pages than it named, and read them all: ${error.message} (${[...new Set(upload.ops.map((op) => `${op.op} ${op.table}`))].join(", ")})`);
        await db.query("ROLLBACK TO SAVEPOINT part_read");
        read = "part, then all";
        results = await attempt(null);
      }
    }
    if (within !== undefined) await within(db, results);
    const settled = results.filter((r) => fresh.has(r.opId));
    if (settled.length > 0) {
      await db.query(
        `UPDATE app.write_ledger l SET status = t.s, rev = t.r FROM unnest($3::text[], $4::text[], $5::int[]) AS t(o, s, r)
         WHERE l.user_id = $1 AND l.install_id = $2 AND l.op_id = t.o`,
        [actor, upload.installId, settled.map((r) => r.opId), settled.map((r) => r.status), settled.map((r) => r.rev ?? null)],
      );
    }
    await db.query("COMMIT");
    const rowWrites = upload.ops.filter((op, i) => results[i]!.status === "applied" && (isDatabaseTable(op.table) || (op.table === "page" && op.data["kind"] === "row"))).length;
    return { results, queries: count(), rowWrites, read };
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

