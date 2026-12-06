import { createHash } from "node:crypto";

/**
 * The write contract's request format (docs/design/m2-sync.md, "Writes"; formula-write-contract.md §2–3),
 * parsed without touching the database.
 *
 * Request: { installId, ops: [{ op, table, id, data?, metadata }] }, where metadata is the JSON string the
 * client wrote to `_metadata`: { opId, createdAt }.
 */
export type OpKind = "PUT" | "PATCH" | "DELETE";
export type Table = "page" | "guest_page";
export type PageOp = {
  op: OpKind;
  /** Guests write through their own guest_page rows (id `${userId}:${pageId}`); the server maps them to pages. */
  table: Table;
  id: string;
  data: Record<string, unknown>;
  opId: string;
  createdAt: number;
  /** sha-256 of the operation's canonical JSON, without its metadata. */
  hash: string;
};
export type Upload = { installId: string; ops: PageOp[] };

export const MAX_OPS = 1_000;
export const MAX_BODY_BYTES = 1_000_000;
const ID = /^[A-Za-z0-9_:.-]{1,200}$/;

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

export const hashOp = (op: { op: string; table: string; id: string; data: unknown }): string =>
  createHash("sha256").update(canonical({ op: op.op, table: op.table, id: op.id, data: op.data })).digest("hex");

function metadata(raw: unknown, at: string): { opId: string; createdAt: number } {
  if (typeof raw !== "string") throw new BadRequest(`${at}: metadata is required`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequest(`${at}: metadata must be JSON`);
  }
  const { opId, createdAt } = (parsed ?? {}) as { opId?: unknown; createdAt?: unknown };
  if (typeof opId !== "string" || !ID.test(opId)) throw new BadRequest(`${at}: metadata.opId is required`);
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) throw new BadRequest(`${at}: metadata.createdAt must be a time in ms`);
  return { opId, createdAt };
}

/** Parse a request body. Throws BadRequest (400) for anything malformed; never for a permission problem. */
export function parseUpload(body: unknown): Upload {
  const { installId, ops } = (body ?? {}) as { installId?: unknown; ops?: unknown };
  if (typeof installId !== "string" || !ID.test(installId)) throw new BadRequest("installId is required");
  if (!Array.isArray(ops) || ops.length === 0) throw new BadRequest("ops must be a non-empty array");
  if (ops.length > MAX_OPS) throw new BadRequest(`at most ${MAX_OPS} operations per request`);
  const seen = new Set<string>();
  const parsed = ops.map((raw, i): PageOp => {
    const at = `ops[${i}]`;
    const o = (raw ?? {}) as { op?: unknown; table?: unknown; id?: unknown; data?: unknown; metadata?: unknown };
    const kind = o.op;
    if (kind !== "PUT" && kind !== "PATCH" && kind !== "DELETE") throw new BadRequest(`${at}: op must be PUT, PATCH or DELETE`);
    const table = o.table;
    if (table !== "page" && table !== "guest_page") throw new BadRequest(`${at}: unknown table`);
    if (typeof o.id !== "string" || !ID.test(o.id)) throw new BadRequest(`${at}: id is malformed`);
    const data = o.data ?? {};
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new BadRequest(`${at}: data must be an object`);
    const { opId, createdAt } = metadata(o.metadata, at);
    if (seen.has(opId)) throw new BadRequest(`${at}: opId ${opId} appears twice`);
    seen.add(opId);
    const op = { op: kind as OpKind, table: table as Table, id: o.id, data: data as Record<string, unknown> };
    return { ...op, opId, createdAt, hash: hashOp(op) };
  });
  return { installId, ops: parsed };
}
