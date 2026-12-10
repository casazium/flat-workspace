import { createHash } from "node:crypto";
import { BadRequest, canonical, MAX_OPS } from "../m2/ops.ts";

/**
 * The write contract's request format for databases (formula-write-contract.md §2; docs/design/m3-databases.md,
 * "Writes"), parsed without touching the database. As M2's, plus three metadata fields:
 * - `props`: the property ids a `row_values` write changed. A PowerSync PATCH carries the whole `cells` object, so the
 *   server applies only these keys, which is what lets two people edit different cells of one row offline.
 * - `baseRev`: the definition's `rev` the device saw when it wrote a formula source.
 * - `afterOpId`: the device's previous queued write to the same definition, so a second offline edit isn't a conflict
 *   with its own first.
 */
export { BadRequest, canonical, MAX_OPS };

export type OpKind = "PUT" | "PATCH" | "DELETE";
export const TABLES = ["database_property", "formula_definition", "row_values"] as const;
export type Table = (typeof TABLES)[number];
export type Meta = { opId: string; createdAt: number; props?: string[]; baseRev?: number; afterOpId?: string };
export type DbOp = {
  op: OpKind;
  table: Table;
  id: string;
  data: Record<string, unknown>;
  /** sha-256 of the operation's canonical JSON, with the metadata that changes its meaning (not opId or createdAt). */
  hash: string;
} & Meta;
export type Upload = { installId: string; ops: DbOp[] };

/** At most this many properties per database (question 4), so at most this many in one write's `props`. */
export const MAX_PROPS = 200;
const ID = /^[A-Za-z0-9_:.-]{1,200}$/;

export const hashOp = (op: { op: string; table: string; id: string; data: unknown; props?: string[]; baseRev?: number; afterOpId?: string }): string =>
  createHash("sha256")
    .update(canonical({ op: op.op, table: op.table, id: op.id, data: op.data, props: op.props ?? null, baseRev: op.baseRev ?? null, afterOpId: op.afterOpId ?? null }))
    .digest("hex");

function meta(raw: unknown, at: string): Meta {
  if (typeof raw !== "string") throw new BadRequest(`${at}: metadata is required`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequest(`${at}: metadata must be JSON`);
  }
  const m = (parsed ?? {}) as Record<string, unknown>;
  const { opId, createdAt, props, baseRev, afterOpId } = m;
  if (typeof opId !== "string" || !ID.test(opId)) throw new BadRequest(`${at}: metadata.opId is required`);
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) throw new BadRequest(`${at}: metadata.createdAt must be a time in ms`);
  const out: Meta = { opId, createdAt };
  if (props !== undefined) {
    if (!Array.isArray(props) || props.length === 0 || props.length > MAX_PROPS || props.some((p) => typeof p !== "string" || !ID.test(p))) {
      throw new BadRequest(`${at}: metadata.props must list 1 to ${MAX_PROPS} property ids`);
    }
    if (new Set(props).size !== props.length) throw new BadRequest(`${at}: metadata.props lists a property twice`);
    out.props = props as string[];
  }
  if (baseRev !== undefined) {
    if (!Number.isInteger(baseRev) || (baseRev as number) < 0) throw new BadRequest(`${at}: metadata.baseRev must be a revision`);
    out.baseRev = baseRev as number;
  }
  if (afterOpId !== undefined) {
    if (typeof afterOpId !== "string" || !ID.test(afterOpId) || afterOpId === opId) throw new BadRequest(`${at}: metadata.afterOpId is malformed`);
    out.afterOpId = afterOpId;
  }
  return out;
}

/** Parse a request body. Throws BadRequest (400) for anything malformed; never for a permission problem. */
export function parseUpload(body: unknown): Upload {
  const { installId, ops } = (body ?? {}) as { installId?: unknown; ops?: unknown };
  if (typeof installId !== "string" || !ID.test(installId)) throw new BadRequest("installId is required");
  if (!Array.isArray(ops) || ops.length === 0) throw new BadRequest("ops must be a non-empty array");
  if (ops.length > MAX_OPS) throw new BadRequest(`at most ${MAX_OPS} operations per request`);
  const seen = new Set<string>();
  const parsed = ops.map((raw, i): DbOp => {
    const at = `ops[${i}]`;
    const o = (raw ?? {}) as { op?: unknown; table?: unknown; id?: unknown; data?: unknown; metadata?: unknown };
    const kind = o.op;
    if (kind !== "PUT" && kind !== "PATCH" && kind !== "DELETE") throw new BadRequest(`${at}: op must be PUT, PATCH or DELETE`);
    if (!TABLES.includes(o.table as Table)) throw new BadRequest(`${at}: unknown table`);
    if (typeof o.id !== "string" || !ID.test(o.id)) throw new BadRequest(`${at}: id is malformed`);
    const data = o.data ?? {};
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new BadRequest(`${at}: data must be an object`);
    const m = meta(o.metadata, at);
    if (seen.has(m.opId)) throw new BadRequest(`${at}: opId ${m.opId} appears twice`);
    seen.add(m.opId);
    const op = { op: kind as OpKind, table: o.table as Table, id: o.id, data: data as Record<string, unknown>, ...m };
    return { ...op, hash: hashOp(op) };
  });
  return { installId, ops: parsed };
}
