import { createHash } from "node:crypto";

/**
 * The upload's request format (docs/design/m2-sync.md, "Writes"; formula-write-contract.md §2–3), parsed without
 * touching the database. Ported from spikes/row-sync/src/m2/ops.ts.
 *
 * A request is `{ installId, ops: [{ op, table, id, data?, metadata }] }`: one entry per row change in PowerSync's
 * upload queue, where `metadata` is the JSON string the client wrote to `_metadata`, `{ opId, createdAt }`.
 */
export type OpKind = "PUT" | "PATCH" | "DELETE";
/**
 * Members write `page` rows; guests, whose devices hold no page rows, write their own `guest_page` rows (apply.ts).
 * Shares and memberships (M2 PR 8b) are rows too, named `user_id:page_id` and `user_id:workspace_id`. So are
 * read-only links (`page_link`) the workspace's switch for them (`workspace.links_enabled`), from M2 PR 12a, and its name.
 */
/**
 * A database's tables (M3 PR 2, databases.ts): its properties, formula sources, views, rows' values and the edges
 * between rows. A row is also a `page` of kind `row`. Conflicts kept for their author can only be dismissed.
 */
export type DatabaseTable = "database_property" | "formula_definition" | "database_view" | "row_values" | "relation_edge" | "property_conflicts";
export const DATABASE_TABLES: readonly DatabaseTable[] = ["database_property", "formula_definition", "database_view", "row_values", "relation_edge", "property_conflicts"];
/** Comments (M5 PR 1, comments.ts): threads on a page's blocks, and the comments in them. */
export type CommentTable = "comment_thread" | "comment";
export const COMMENT_TABLES: readonly CommentTable[] = ["comment_thread", "comment"];
/** A person's own notifications, which they mark read (M5 PR 2), and what they chose about them (PR 3); notifications.ts. */
export type NotificationTable = "notification" | "notification_setting";
export const NOTIFICATION_TABLES: readonly NotificationTable[] = ["notification", "notification_setting"];
/** The pages a person keeps at the top of their own sidebar (M1b PR 1, favorites.ts). */
export type FavoriteTable = "favorite";
export type Table = "page" | "guest_page" | "page_share" | "workspace_member" | "page_link" | "workspace" | DatabaseTable | CommentTable | NotificationTable | FavoriteTable;
export const TABLES: readonly Table[] = ["page", "guest_page", "page_share", "workspace_member", "page_link", "workspace", ...DATABASE_TABLES, ...COMMENT_TABLES, ...NOTIFICATION_TABLES, "favorite"];
export const isDatabaseTable = (table: Table): table is DatabaseTable => (DATABASE_TABLES as readonly string[]).includes(table);
export const isNotificationTable = (table: Table): table is NotificationTable => (NOTIFICATION_TABLES as readonly string[]).includes(table);
export const isCommentTable = (table: Table): table is CommentTable => (COMMENT_TABLES as readonly string[]).includes(table);
export type Op = {
  op: OpKind;
  table: Table;
  id: string;
  data: Record<string, unknown>;
  opId: string;
  /** When the client made the change, in ms since the epoch: the client's own clock. */
  createdAt: number;
  /**
   * On a removal or a change to guest: the person's read-only links an owner or admin keeps (decision 8). A DELETE
   * carries no columns, so this rides in the metadata, and counts in the hash.
   */
  keepLinks?: string[];
  /**
   * A `row_values` PATCH: the properties whose cells it changed. PowerSync sends the whole `cells` object, so the
   * server applies only these keys, and two people's edits to different cells of a row both survive (decision 0046).
   * A `database_view` PATCH: the parts of the view it changed (decision 0161), for the same reason.
   */
  props?: string[];
  /** A formula definition edit: the `rev` the device saw (formula-write-contract.md §3). */
  baseRev?: number;
  /** A formula definition edit: the device's previous queued write to the same definition, whose revision it continues. */
  afterOpId?: string;
  /** sha-256 of the operation's canonical JSON without its metadata, but with keepLinks: a retry must send the same operation. */
  hash: string;
};
export type Upload = { installId: string; ops: Op[] };

export const MAX_OPS = 1_000;
export const MAX_BODY_BYTES = 1_000_000;
/** Row ids, install ids and op ids: what the schema allows for ids, minus whitespace and a few separators. */
const ID = /^[A-Za-z0-9_:.-]{1,200}$/;

/** A request the client must not retry as it is: answered 400. Never used for a permission problem. */
export class BadRequest extends Error {
  override name = "BadRequest";
}

/** JSON with object keys sorted, so the same operation always hashes the same. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

type Hashed = { op: string; table: string; id: string; data: unknown; keepLinks?: readonly string[]; props?: readonly string[]; baseRev?: number; afterOpId?: string };
const EXTRA = ["keepLinks", "props", "baseRev", "afterOpId"] as const;

/**
 * What an operation says, for its hash. A new page's maker is left out: one version of the app sends it and another
 * doesn't, and the same change may be sent by either (decision 0134).
 */
function said(op: Hashed): unknown {
  if (op.table !== "page" || op.op !== "PUT") return op.data;
  const { created_by: _maker, ...rest } = op.data as Record<string, unknown>;
  return rest;
}

/** Metadata that changes an operation's meaning counts in its hash, and only when present, so M2's hashes are unchanged. */
export const hashOp = (op: Hashed): string =>
  createHash("sha256")
    .update(canonical({ op: op.op, table: op.table, id: op.id, data: said(op), ...Object.fromEntries(EXTRA.flatMap((k) => (op[k] === undefined ? [] : [[k, op[k]]]))) }))
    .digest("hex");

/** At most this many links kept in one removal: more than a person would choose one by one. */
export const MAX_KEEP_LINKS = 1_000;
/** At most this many properties in a database (M3 question 4), so at most this many in one cell edit's `props`. */
export const MAX_PROPS = 200;

type Meta = { opId: string; createdAt: number; keepLinks?: string[]; props?: string[]; baseRev?: number; afterOpId?: string };

/** The database metadata fields, each checked when present. */
function databaseMeta(m: Record<string, unknown>, opId: string, at: string): Pick<Meta, "props" | "baseRev" | "afterOpId"> {
  const out: Pick<Meta, "props" | "baseRev" | "afterOpId"> = {};
  const { props, baseRev, afterOpId } = m;
  if (props !== undefined) {
    if (!Array.isArray(props) || props.length === 0 || props.length > MAX_PROPS || !props.every((p) => typeof p === "string" && ID.test(p)) || new Set(props).size !== props.length) {
      throw new BadRequest(`${at}: metadata.props must list 1 to ${MAX_PROPS} different property ids`);
    }
    out.props = props as string[];
  }
  if (baseRev !== undefined) {
    if (typeof baseRev !== "number" || !Number.isSafeInteger(baseRev) || baseRev < 0) throw new BadRequest(`${at}: metadata.baseRev must be a revision`);
    out.baseRev = baseRev;
  }
  if (afterOpId !== undefined) {
    if (typeof afterOpId !== "string" || !ID.test(afterOpId) || afterOpId === opId) throw new BadRequest(`${at}: metadata.afterOpId must name another operation`);
    out.afterOpId = afterOpId;
  }
  return out;
}

function metadata(raw: unknown, at: string): Meta {
  if (typeof raw !== "string") throw new BadRequest(`${at}: metadata is required`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequest(`${at}: metadata must be JSON`);
  }
  const m = (parsed !== null && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const { opId, createdAt, keepLinks } = m;
  if (typeof opId !== "string" || !ID.test(opId)) throw new BadRequest(`${at}: metadata.opId is required`);
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) throw new BadRequest(`${at}: metadata.createdAt must be a time in ms`);
  const extra = databaseMeta(m, opId, at);
  if (keepLinks === undefined) return { opId, createdAt, ...extra };
  if (!Array.isArray(keepLinks) || keepLinks.length > MAX_KEEP_LINKS || !keepLinks.every((id) => typeof id === "string" && ID.test(id)) || new Set(keepLinks).size !== keepLinks.length) {
    throw new BadRequest(`${at}: metadata.keepLinks must be at most ${MAX_KEEP_LINKS} different link ids`);
  }
  return { opId, createdAt, keepLinks: keepLinks as string[], ...extra };
}

/** Parses a request body. Throws BadRequest for anything malformed. */
export function parseUpload(body: unknown): Upload {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new BadRequest("the body must be an object");
  const { installId, ops, ...rest } = body as { installId?: unknown; ops?: unknown };
  if (Object.keys(rest).length > 0) throw new BadRequest(`unknown field ${Object.keys(rest)[0]}`);
  if (typeof installId !== "string" || !ID.test(installId)) throw new BadRequest("installId is required");
  if (!Array.isArray(ops) || ops.length === 0) throw new BadRequest("ops must be a non-empty array");
  if (ops.length > MAX_OPS) throw new BadRequest(`at most ${MAX_OPS} operations per request`);
  const seen = new Set<string>();
  const parsed = ops.map((raw: unknown, i): Op => {
    const at = `ops[${i}]`;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new BadRequest(`${at} must be an object`);
    const o = raw as { op?: unknown; table?: unknown; id?: unknown; data?: unknown; metadata?: unknown };
    const kind = o.op;
    if (kind !== "PUT" && kind !== "PATCH" && kind !== "DELETE") throw new BadRequest(`${at}: op must be PUT, PATCH or DELETE`);
    const table = o.table;
    if (!TABLES.includes(table as Table)) throw new BadRequest(`${at}: unknown table`);
    if (typeof o.id !== "string" || !ID.test(o.id)) throw new BadRequest(`${at}: id is malformed`);
    const data = o.data ?? {};
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new BadRequest(`${at}: data must be an object`);
    const { opId, createdAt, ...extra } = metadata(o.metadata, at);
    if (seen.has(opId)) throw new BadRequest(`${at}: opId ${opId} appears twice`);
    seen.add(opId);
    if (extra.props !== undefined && !((table === "row_values" || table === "database_view") && kind === "PATCH")) throw new BadRequest(`${at}: metadata.props is for edits of cells and views`);
    if ((extra.baseRev !== undefined || extra.afterOpId !== undefined) && !(table === "formula_definition" && kind === "PATCH")) {
      throw new BadRequest(`${at}: metadata.baseRev and afterOpId are for formula edits`);
    }
    const op = { op: kind as OpKind, table: table as Table, id: o.id, data: data as Record<string, unknown>, ...extra };
    return { ...op, opId, createdAt, hash: hashOp(op) };
  });
  return { installId, ops: parsed };
}
