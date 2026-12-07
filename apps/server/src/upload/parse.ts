import { createHash } from "node:crypto";

/**
 * The upload's request format (docs/design/m2-sync.md, "Writes"; formula-write-contract.md §2–3), parsed without
 * touching the database. Ported from spikes/row-sync/src/m2/ops.ts.
 *
 * A request is `{ installId, ops: [{ op, table, id, data?, metadata }] }`: one entry per row change in PowerSync's
 * upload queue, where `metadata` is the JSON string the client wrote to `_metadata`, `{ opId, createdAt }`.
 */
export type OpKind = "PUT" | "PATCH" | "DELETE";
/** Members write `page` rows; guests, whose devices hold no page rows, write their own `guest_page` rows (apply.ts). */
export type Table = "page" | "guest_page";
export type Op = {
  op: OpKind;
  table: Table;
  id: string;
  data: Record<string, unknown>;
  opId: string;
  /** When the client made the change, in ms since the epoch: the client's own clock. */
  createdAt: number;
  /** sha-256 of the operation's canonical JSON without its metadata: a retry must send the same operation. */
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
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) throw new BadRequest(`${at}: metadata.createdAt must be a time in ms`);
  return { opId, createdAt };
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
    if (table !== "page" && table !== "guest_page") throw new BadRequest(`${at}: unknown table`);
    if (typeof o.id !== "string" || !ID.test(o.id)) throw new BadRequest(`${at}: id is malformed`);
    const data = o.data ?? {};
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new BadRequest(`${at}: data must be an object`);
    const { opId, createdAt } = metadata(o.metadata, at);
    if (seen.has(opId)) throw new BadRequest(`${at}: opId ${opId} appears twice`);
    seen.add(opId);
    const op = { op: kind, table, id: o.id, data: data as Record<string, unknown> } as const;
    return { ...op, opId, createdAt, hash: hashOp(op) };
  });
  return { installId, ops: parsed };
}
