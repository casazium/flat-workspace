import type pg from "pg";
import { refreshGuestPages } from "./guest.ts";
import type { PageOp, Upload } from "./ops.ts";

/**
 * The write endpoint's core (docs/design/m2-sync.md, "Writes"), for page writes. One transaction per
 * request; per operation: ledger, expiry, dependency, then permission and apply in a savepoint.
 */
export type Status = "applied" | "duplicate" | "expired" | "skipped:dependency" | `rejected:${Code}`;
export type Code = "not_found" | "invalid" | "cycle" | "clock" | "payload_mismatch";
export type Result = { opId: string; status: Status; originalStatus?: Status };

export const MAX_AGE_MS = 30 * 86_400_000;
export const MAX_SKEW_MS = 5 * 60_000;

/** A refusal the client can't fix by retrying. "not_found" also covers forbidden, so ids aren't revealed. */
export class Rejection extends Error {
  override name = "Rejection";
  readonly code: Code;
  constructor(code: Code, message: string = code) {
    super(message);
    this.code = code;
  }
}

type Role = "owner" | "admin" | "member" | "guest";
type PageRow = {
  id: string;
  workspace_id: string;
  scope: "workspace" | "private";
  owner_id: string | null;
  parent_id: string | null;
  trashed_at: Date | null;
};

const PATCHABLE = new Set(["title", "icon", "parent_id", "sort_key", "trashed_at", "scope"]);
const CREATABLE = new Set(["workspace_id", "scope", "parent_id", "title", "icon", "sort_key"]);

async function page(tx: pg.PoolClient, id: unknown): Promise<PageRow | undefined> {
  if (typeof id !== "string") return undefined;
  const { rows } = await tx.query<PageRow>("SELECT id, workspace_id, scope, owner_id, parent_id, trashed_at FROM page WHERE id = $1", [id]);
  return rows[0];
}

async function role(tx: pg.PoolClient, userId: string, workspaceId: string): Promise<Role | undefined> {
  const { rows } = await tx.query<{ role: Role }>("SELECT role FROM member WHERE user_id = $1 AND workspace_id = $2", [userId, workspaceId]);
  return rows[0]?.role;
}

async function guestLevel(tx: pg.PoolClient, userId: string, pageId: string): Promise<"view" | "edit" | undefined> {
  const { rows } = await tx.query<{ level: "view" | "edit" }>("SELECT level FROM guest_page WHERE user_id = $1 AND page_id = $2", [userId, pageId]);
  return rows[0]?.level;
}

/** May this user edit this existing page? Guests through guest_page; others by scope. */
async function canEdit(tx: pg.PoolClient, userId: string, p: PageRow): Promise<Role | undefined> {
  const r = await role(tx, userId, p.workspace_id);
  if (r === undefined) return undefined;
  if (p.scope === "private") return p.owner_id === userId ? r : undefined;
  if (r === "guest") return (await guestLevel(tx, userId, p.id)) === "edit" ? r : undefined;
  return r;
}

/** True if `candidate` is `pageId` or one of its descendants (walks up from candidate). */
async function wouldCycle(tx: pg.PoolClient, pageId: string, candidate: string): Promise<boolean> {
  const { rows } = await tx.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id FROM page WHERE id = $2
       UNION ALL SELECT p.id, p.parent_id FROM page p JOIN up ON p.id = up.parent_id)
     SELECT 1 FROM up WHERE id = $1 LIMIT 1`,
    [pageId, candidate],
  );
  return rows.length > 0;
}

const text = (v: unknown, max: number): string | null => {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string" || v.length > max) throw new Rejection("invalid");
  return v;
};

async function create(tx: pg.PoolClient, userId: string, op: PageOp): Promise<string> {
  for (const k of Object.keys(op.data)) if (!CREATABLE.has(k)) throw new Rejection("invalid", `column ${k} isn't writable`);
  if (await page(tx, op.id)) throw new Rejection("not_found", "id exists");
  const workspaceId = op.data["workspace_id"];
  if (typeof workspaceId !== "string") throw new Rejection("invalid");
  const r = await role(tx, userId, workspaceId);
  if (r === undefined) throw new Rejection("not_found");
  const scope = op.data["scope"] ?? "workspace";
  if (scope !== "workspace" && scope !== "private") throw new Rejection("invalid");
  if (scope === "private" && r === "guest") throw new Rejection("not_found");
  const parentId = op.data["parent_id"] ?? null;
  if (parentId === null) {
    if (r === "guest") throw new Rejection("not_found", "guests can't create top-level pages");
  } else {
    const parent = await page(tx, parentId);
    if (!parent || parent.workspace_id !== workspaceId || parent.scope !== scope || !(await canEdit(tx, userId, parent))) throw new Rejection("not_found");
  }
  const ownerId = scope === "private" ? userId : null;
  await tx.query(
    `INSERT INTO page (id, workspace_id, scope, scope_id, owner_id, parent_id, title, icon, sort_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [op.id, workspaceId, scope, ownerId ?? workspaceId, ownerId, parentId, text(op.data["title"], 2_000) ?? "", text(op.data["icon"], 64), text(op.data["sort_key"], 200)],
  );
  return workspaceId;
}

async function patch(tx: pg.PoolClient, userId: string, op: PageOp): Promise<void> {
  for (const k of Object.keys(op.data)) if (!PATCHABLE.has(k)) throw new Rejection("invalid", `column ${k} isn't writable`);
  const p = await page(tx, op.id);
  if (!p) throw new Rejection("not_found");
  const r = await canEdit(tx, userId, p);
  if (r === undefined) throw new Rejection("not_found");
  const sets: string[] = [];
  const values: unknown[] = [op.id];
  const set = (col: string, value: unknown) => {
    values.push(value);
    sets.push(`${col} = $${values.length}`);
  };
  if ("title" in op.data) set("title", text(op.data["title"], 2_000) ?? "");
  if ("icon" in op.data) set("icon", text(op.data["icon"], 64));
  if ("sort_key" in op.data) {
    const key = text(op.data["sort_key"], 200);
    if (key === null) throw new Rejection("invalid");
    set("sort_key", key);
  }
  if ("trashed_at" in op.data) set("trashed_at", op.data["trashed_at"] === null ? null : new Date());

  // Moves: parent and, for members, scope (into or out of their Private section). The subtree follows.
  let scope = p.scope;
  if ("scope" in op.data && op.data["scope"] !== p.scope) {
    if (r === "guest" || (op.data["scope"] !== "workspace" && op.data["scope"] !== "private")) throw new Rejection("not_found");
    scope = op.data["scope"];
  }
  let moved = scope !== p.scope;
  if ("parent_id" in op.data && op.data["parent_id"] !== p.parent_id) {
    const parentId = op.data["parent_id"];
    if (parentId === null) {
      if (r === "guest") throw new Rejection("not_found", "guests can't make top-level pages");
    } else {
      const parent = await page(tx, parentId);
      if (!parent || parent.workspace_id !== p.workspace_id || parent.scope !== scope || !(await canEdit(tx, userId, parent))) throw new Rejection("not_found");
      if (await wouldCycle(tx, op.id, parent.id)) throw new Rejection("cycle");
    }
    set("parent_id", parentId);
    moved = true;
  } else if (scope !== p.scope && p.parent_id !== null) {
    throw new Rejection("invalid", "a page changing section needs a new parent or none");
  }
  if (sets.length === 0 && scope === p.scope) return;
  if (sets.length > 0) await tx.query(`UPDATE page SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, values);
  if (scope !== p.scope) {
    if (scope === "private") await tx.query("DELETE FROM page_share WHERE page_id IN (SELECT id FROM subtree($1))", [op.id]);
    const ownerId = scope === "private" ? userId : null;
    await tx.query(
      "UPDATE page SET scope = $2, owner_id = $3, scope_id = $4, updated_at = now() WHERE id IN (SELECT id FROM subtree($1))",
      [op.id, scope, ownerId, ownerId ?? p.workspace_id],
    );
  }
  await refreshGuestPages(tx, p.workspace_id, op.id, { subtree: moved });
}

async function remove(tx: pg.PoolClient, userId: string, op: PageOp): Promise<void> {
  const p = await page(tx, op.id);
  if (!p) throw new Rejection("not_found");
  const r = await canEdit(tx, userId, p);
  // Deleting from the trash: owners and admins for workspace pages, the owner for private ones.
  const allowed = p.scope === "private" ? r !== undefined : r === "owner" || r === "admin";
  if (!allowed) throw new Rejection("not_found");
  if (p.trashed_at === null) throw new Rejection("invalid", "only trashed pages can be deleted");
  // Children first; guest_page and page_share rows go by cascade.
  await tx.query(
    `WITH RECURSIVE sub AS (SELECT id, 0 AS depth FROM page WHERE id = $1
       UNION ALL SELECT p.id, sub.depth + 1 FROM page p JOIN sub ON p.parent_id = sub.id)
     DELETE FROM page WHERE id IN (SELECT id FROM sub)`,
    [op.id],
  );
}

/** Workspaces an upload touches, so their access locks are taken up front in one order (no deadlocks). */
async function workspacesOf(tx: pg.PoolClient, ops: readonly PageOp[]): Promise<string[]> {
  const ids = ops.map((o) => (o.table === "guest_page" ? o.id.slice(o.id.indexOf(":") + 1) : o.id));
  const { rows } = await tx.query<{ workspace_id: string }>("SELECT DISTINCT workspace_id FROM page WHERE id = ANY($1)", [ids]);
  const all = new Set(rows.map((r) => r.workspace_id));
  for (const o of ops) if (typeof o.data["workspace_id"] === "string") all.add(o.data["workspace_id"]);
  return [...all].sort();
}

export type ApplyOptions = { now?: number };

/**
 * Apply an upload for a user. Always returns one result per operation; throws only for errors the
 * client should retry (the transaction rolls back, and the ledger with it).
 */
export async function applyUpload(pool: pg.Pool, userId: string, upload: Upload, { now = Date.now() }: ApplyOptions = {}): Promise<Result[]> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    for (const ws of await workspacesOf(tx, upload.ops)) await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ws]);
    const results: Result[] = [];
    const failedRows = new Set<string>();
    for (const op of upload.ops) {
      const key = [userId, upload.installId, op.opId];
      const claimed = await tx.query(
        "INSERT INTO write_ledger (user_id, install_id, op_id, hash, status) VALUES ($1, $2, $3, $4, 'pending') ON CONFLICT DO NOTHING RETURNING 1",
        [...key, op.hash],
      );
      if (claimed.rowCount === 0) {
        const { rows } = await tx.query<{ hash: string; status: Status }>(
          "SELECT hash, status FROM write_ledger WHERE user_id = $1 AND install_id = $2 AND op_id = $3",
          key,
        );
        const prior = rows[0]!;
        results.push(prior.hash === op.hash ? { opId: op.opId, status: "duplicate", originalStatus: prior.status } : { opId: op.opId, status: "rejected:payload_mismatch" });
        continue;
      }
      const status = await applyOne(tx, userId, op, now, failedRows);
      if (status !== "applied") failedRows.add(op.id);
      await tx.query("UPDATE write_ledger SET status = $4 WHERE user_id = $1 AND install_id = $2 AND op_id = $3", [...key, status]);
      results.push({ opId: op.opId, status });
    }
    await tx.query("COMMIT");
    return results;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}

/** Columns of a guest's guest_page row that map to page columns; the rest are derived and ignored. */
const GUEST_WRITABLE = new Set(["title", "icon", "parent_id", "sort_key", "trashed_at", "workspace_id"]);
const DERIVED = new Set(["user_id", "page_id", "level"]);

/** A write to a guest's own guest_page row is a write to the page it stands for. */
export function asPageOp(userId: string, op: PageOp): PageOp {
  if (op.table === "page") return op;
  const prefix = `${userId}:`;
  if (!op.id.startsWith(prefix) || op.id.length === prefix.length) throw new Rejection("not_found");
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(op.data)) {
    if (GUEST_WRITABLE.has(k)) data[k] = v;
    else if (!DERIVED.has(k)) throw new Rejection("invalid", `column ${k} isn't writable`);
  }
  return { ...op, table: "page", id: op.id.slice(prefix.length), data };
}

async function applyOne(tx: pg.PoolClient, userId: string, raw: PageOp, now: number, failedRows: ReadonlySet<string>): Promise<Status> {
  if (raw.createdAt > now + MAX_SKEW_MS) return "rejected:clock";
  if (now - raw.createdAt > MAX_AGE_MS) return "expired";
  if (failedRows.has(raw.id)) return "skipped:dependency";
  await tx.query("SAVEPOINT op");
  try {
    const op = asPageOp(userId, raw);
    if (op.op === "PUT") {
      const ws = await create(tx, userId, op);
      await refreshGuestPages(tx, ws, op.id, { subtree: false });
    } else if (op.op === "PATCH") await patch(tx, userId, op);
    else await remove(tx, userId, op);
    await tx.query("RELEASE SAVEPOINT op");
    return "applied";
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT op");
    if (error instanceof Rejection) return `rejected:${error.code}`;
    // Constraint and type errors are the client's data, not a server fault.
    const code = (error as { code?: string }).code;
    if (code !== undefined && /^(22|23)/.test(code)) return "rejected:invalid";
    throw error;
  }
}
