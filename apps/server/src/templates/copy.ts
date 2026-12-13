import type { Role } from "@workspace/access";
import { loadPageAccess } from "@workspace/db/access";
import { storedBody } from "@workspace/sync/body";
import { addDays, instantiate, isDay, templateById, type Copy } from "@workspace/templates";
import { DIGITS, keyAfter, MAX_KEY_LENGTH } from "@workspace/schema/order";
import { createHash } from "node:crypto";
import type pg from "pg";
import { applyUpload, type Result } from "../upload/apply.ts";
import { hashOp, type Op, type Table } from "../upload/parse.ts";

/**
 * Starting a page from a template (M1b PR 4; docs/design/m1b-workspace.md, "Templates"; decision 0075). A copy is one
 * upload, applied with the member as the writer through every check their own edits get; in the same transaction go
 * the pages' bodies and the record of the request. Anything refused undoes all of it.
 *
 * Asking twice makes one copy. The device makes an id for the request; every id in the copy is derived from it and
 * the person, so a repeat is the same operations, and the record answers it. Two asking at once: the second waits on
 * the first's ledger rows, finds them taken, and reads the first's record.
 */

export class TemplateRequestError extends Error {
  override name = "TemplateRequestError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Destination = "top" | "private" | "page";
export type TemplateRequest = { requestId: string; template: string; destination: Destination; parentId: string | null; today: string };
export type Asker = { userId: string; workspaceId: string; role: Role };
export type Made = { pageId: string; repeated: boolean };

export const REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** The record of a request already answered, and the request it came from: the same request answers with its copy. */
type Recorded = { workspace_id: string; template: string; destination: Destination; parent_id: string | null; page_id: string };

async function recorded(db: pg.Pool | pg.ClientBase, userId: string, requestId: string): Promise<Recorded | undefined> {
  const found = await db.query<Recorded>("SELECT workspace_id, template, destination, parent_id, page_id FROM app.template_request WHERE user_id = $1 AND request_id = $2", [userId, requestId]);
  return found.rows[0];
}

function answer(record: Recorded, asker: Asker, request: TemplateRequest): Made {
  const same = record.workspace_id === asker.workspaceId && record.template === request.template && record.destination === request.destination && record.parent_id === request.parentId;
  if (!same) throw new TemplateRequestError(409, "this request was already used for another template or place; make a new one");
  return { pageId: record.page_id, repeated: true };
}

/**
 * The person's day can be the server's UTC day, the day before or the day after: time zones run from 12 hours behind
 * UTC to 14 ahead, so no real zone is refused (a few hours either side of UTC midnight, a day no zone has yet is let
 * through too). Anything further is a device whose clock is wrong, and its dates would be too.
 */
export function plausibleDay(today: string, now: number): boolean {
  if (!isDay(today)) return false;
  const utc = new Date(now).toISOString().slice(0, 10);
  return today === utc || today === addDays(utc, -1) || today === addDays(utc, 1);
}

/** Sort keys as packages/schema makes them; the upload takes any text up to 200 characters, so others are skipped. */
const SORT_KEY = "^[0-9A-Za-z]{1,200}$";

/**
 * The key the copy's top page goes after: after the last sibling's key, with a few characters derived from the request,
 * so copies made at the same moment into one place (each read the same last sibling) get different keys, and a
 * repeat of one request gets the same. Throws when there's no room after the last sibling.
 */
export function afterKeyOf(last: string | null, userId: string, requestId: string): string {
  let next: string;
  try {
    next = keyAfter(last);
  } catch {
    throw new TemplateRequestError(409, "there's no room after the last page there; move it and try again");
  }
  // Base62 from the hash, never ending in "z", so the key the copy gets (one more than this) has room after it too.
  const suffix = [...createHash("sha256").update(`order\u0000${userId}\u0000${requestId}`).digest()].slice(0, 6).map((b, i) => DIGITS[b % (i === 5 ? DIGITS.length - 1 : DIGITS.length)]!).join("");
  // Near the longest key there's no room for the characters: the copy goes just after the last sibling.
  if (next.length + suffix.length > MAX_KEY_LENGTH - 1) return last!;
  return next + suffix;
}

/** Where the copy goes: the workspace's top, the person's Private section, or a page they can edit. */
async function placeOf(pool: pg.Pool, asker: Asker, request: TemplateRequest): Promise<{ scope: "workspace" | "private"; last: string | null }> {
  if ((request.destination === "page") !== (request.parentId !== null)) throw new TemplateRequestError(400, "name a page exactly when the copy goes inside one");
  let scope: "workspace" | "private" = request.destination === "private" ? "private" : "workspace";
  if (request.parentId !== null) {
    const level = await loadPageAccess(pool, asker.userId, request.parentId);
    // A page in the trash gives nobody access (packages/access), so it's "not found" here too.
    const found = await pool.query<{ workspace_id: string; kind: string; scope: "workspace" | "private" }>(
      "SELECT workspace_id, kind, scope FROM app.page WHERE id = $1",
      [request.parentId],
    );
    const page = found.rows[0];
    if (level === "none" || page === undefined || page.workspace_id !== asker.workspaceId) throw new TemplateRequestError(404, "the page it goes in wasn't found");
    if (level !== "edit") throw new TemplateRequestError(403, "you can view that page but not add pages to it");
    if (page.kind !== "page") throw new TemplateRequestError(400, "a copy goes inside a page, not a database or a row");
    scope = page.scope;
  }
  const last =
    request.parentId === null
      ? await pool.query<{ key: string | null }>(
          `SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = $2 AND (scope = 'workspace' OR owner_id = $3) AND sort_key ~ $4`,
          [asker.workspaceId, scope, asker.userId, SORT_KEY],
        )
      : await pool.query<{ key: string | null }>(`SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE parent_id = $1 AND sort_key ~ $2`, [request.parentId, SORT_KEY]);
  return { scope, last: last.rows[0]?.key ?? null };
}

/** An id derived from the person, the request and what it's for: the same request makes the same ids, and nobody else's. */
export const derived = (userId: string, requestId: string, what: string, length: number): string =>
  createHash("sha256").update(`template\u0000${userId}\u0000${requestId}\u0000${what}`).digest("base64url").slice(0, length);

/** The copy's operations, in the order the upload writes them: pages (parents first), then databases' tables. */
export function operationsOf(copy: Copy, workspaceId: string, parentId: string | null, scope: "workspace" | "private"): Op[] {
  const op = (table: Table, id: string, data: Record<string, unknown>): Op => {
    const base = { op: "PUT" as const, table, id, data };
    return { ...base, opId: `${table}.${id}`, createdAt: 0, hash: hashOp(base) };
  };
  return [
    ...copy.pages.map((p) => op("page", p.id, { workspace_id: workspaceId, parent_id: p.parentId ?? parentId, scope, title: p.title, sort_key: p.sortKey, kind: p.kind })),
    ...copy.properties.map((p) => op("database_property", p.id, { database_id: p.databaseId, position: p.position, property: p.property })),
    ...copy.formulas.map((f) => op("formula_definition", f.propertyId, { database_id: f.databaseId, language_version: 1, source: f.source, rev: 0 })),
    ...copy.views.map((v) => op("database_view", v.id, { database_id: v.databaseId, position: v.position, view: v.view })),
    ...copy.rows.map((r) => op("row_values", r.id, { database_id: r.databaseId, cells: r.cells })),
    ...copy.edges.map((e) => op("relation_edge", e.id, { database_id: e.databaseId, property_id: e.propertyId, from_row: e.fromRow, to_row: e.toRow })),
  ];
}

/** A request another one answered while this one waited: read its record. */
class Repeated extends Error {
  override name = "Repeated";
}

/** Some of the copy's operations were refused: nothing of it is kept. */
class Refused extends Error {
  override name = "Refused";
  readonly results: readonly Result[];
  readonly reason: string | undefined;
  constructor(results: readonly Result[]) {
    super(`${results[0]!.status}${results[0]!.reason === undefined ? "" : `: ${results[0]!.reason}`}`);
    this.results = results;
    this.reason = results[0]!.reason;
  }
}

/** Makes the copy a request asks for, or answers a repeat with the copy it made. */
export async function copyTemplate(pool: pg.Pool, asker: Asker, request: TemplateRequest, now: number = Date.now(), onRowsWritten: (rows: number) => void = () => {}): Promise<Made> {
  if (asker.role === "guest") throw new TemplateRequestError(403, "templates are for members");
  if (!REQUEST_ID.test(request.requestId)) throw new TemplateRequestError(400, "a request id is 16 to 64 letters, digits, - or _");
  const template = templateById(request.template);
  if (template === undefined) throw new TemplateRequestError(400, "there's no such template");
  const before = await recorded(pool, asker.userId, request.requestId);
  if (before !== undefined) return answer(before, asker, request);
  if (!plausibleDay(request.today, now)) throw new TemplateRequestError(400, "the day sent is more than a day from the server's; check the device's date");
  const place = await placeOf(pool, asker, request);
  const { userId, workspaceId } = asker;
  const copy = instantiate(template, {
    pageId: (key) => `p_${derived(userId, request.requestId, `page:${key}`, 22)}`,
    propertyId: (key) => `p_${derived(userId, request.requestId, `property:${key}`, 22)}`,
    otherId: (key) => `t_${derived(userId, request.requestId, `other:${key}`, 22)}`,
    today: request.today,
    me: userId,
    afterKey: afterKeyOf(place.last, userId, request.requestId),
  });
  const ops = operationsOf(copy, workspaceId, request.parentId, place.scope).map((op) => ({ ...op, createdAt: now }));
  try {
    const applied = await applyUpload(
      pool,
      userId,
      { installId: `template.${request.requestId}`, ops },
      {
        now,
        within: async (db, results) => {
          // A duplicate counts only if what it repeats was applied: one refused before (under this install id) is refused.
          const refused = results.filter((r) => r.status !== "applied" && !(r.status === "duplicate" && r.originalStatus === "applied"));
          if (refused.length > 0) throw new Refused(refused);
          const record = await db.query(
            `INSERT INTO app.template_request (user_id, request_id, workspace_id, template, destination, parent_id, page_id) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT DO NOTHING RETURNING 1`,
            [userId, request.requestId, workspaceId, request.template, request.destination, request.parentId, copy.top],
          );
          // Another request with this id finished while this one waited for it: its copy is the answer.
          if (record.rowCount === 0) throw new Repeated();
          for (const body of copy.bodies) {
            await db.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT (page_id) DO NOTHING", [body.pageId, storedBody(body.doc)]);
          }
        },
      },
    );
    if (applied.rowWrites > 0) onRowsWritten(applied.rowWrites);
    return { pageId: copy.top, repeated: false };
  } catch (error) {
    if (error instanceof Repeated) return answer((await recorded(pool, userId, request.requestId))!, asker, request);
    if (error instanceof Refused) {
      // The same id sent at the same moment for another place: refused here as a different change, answered as one.
      const since = await recorded(pool, userId, request.requestId);
      if (since !== undefined) return answer(since, asker, request);
      // The place changed since it was checked (the page trashed, moved or no longer theirs): answered as the check would.
      await placeOf(pool, asker, request);
      const lost = error.results.some((r) => r.status === "rejected:not_found" || r.status === "rejected:forbidden" || r.originalStatus === "rejected:not_found" || r.originalStatus === "rejected:forbidden");
      throw new TemplateRequestError(lost ? 404 : 409, lost ? "you can no longer add pages there" : `the copy couldn't be made${error.reason === undefined ? "" : `: ${error.reason}`}`);
    }
    throw error;
  }
}
