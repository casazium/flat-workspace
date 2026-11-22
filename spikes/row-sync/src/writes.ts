import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type pg from "pg";
import { bearer, TokenError, verifyToken } from "./jwt.ts";

/**
 * The spike's write path. Clients upload queued writes (PowerSync's CRUD entries: PUT, PATCH, DELETE);
 * the backend checks the user may write each row, then applies the whole batch in one transaction.
 */
export type Op = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> };

/** Columns a client may set. workspace_id is fixed at creation; id comes from the op. */
const EDITABLE = new Set(["title", "status", "priority", "due_date", "assignee", "position"]);
const CREATE = new Set([...EDITABLE, "workspace_id", "database_id"]);

export class WriteError extends Error {
  override name = "WriteError";
  readonly status: 400 | 403 | 422;
  constructor(status: 400 | 403 | 422, message: string) {
    super(message);
    this.status = status;
  }
}

export function parseOps(body: unknown): Op[] {
  const ops = (body as { ops?: unknown } | null)?.ops;
  if (!Array.isArray(ops) || ops.length === 0) throw new WriteError(400, "body must be { ops: [...] } with at least one op");
  if (ops.length > 1_000) throw new WriteError(400, "at most 1000 ops per batch");
  return ops.map((raw, i) => {
    const op = raw as Partial<Op>;
    if (op.op !== "PUT" && op.op !== "PATCH" && op.op !== "DELETE") throw new WriteError(400, `ops[${i}]: op must be PUT, PATCH or DELETE`);
    if (op.table !== "db_row") throw new WriteError(422, `ops[${i}]: table "${String(op.table)}" isn't writable`);
    if (typeof op.id !== "string" || !/^\S{1,200}$/.test(op.id)) throw new WriteError(400, `ops[${i}]: id must be a non-blank string`);
    if (op.op !== "DELETE" && (typeof op.data !== "object" || op.data === null || Array.isArray(op.data))) {
      throw new WriteError(400, `ops[${i}]: ${op.op} needs a data object`);
    }
    const allowed = op.op === "PUT" ? CREATE : EDITABLE;
    for (const key of Object.keys(op.data ?? {})) {
      if (!allowed.has(key)) throw new WriteError(422, `ops[${i}]: column "${key}" isn't writable`);
    }
    return op as Op;
  });
}

async function isMember(tx: pg.PoolClient, userId: string, workspaceId: unknown): Promise<boolean> {
  const { rowCount } = await tx.query("SELECT 1 FROM member WHERE user_id = $1 AND workspace_id = $2", [userId, workspaceId]);
  return rowCount === 1;
}

/** Apply a batch for a user, atomically. Returns how many ops changed a row. */
export async function applyOps(pool: pg.Pool, userId: string, ops: readonly Op[]): Promise<number> {
  const tx = await pool.connect();
  let changed = 0;
  try {
    await tx.query("BEGIN");
    for (const [i, op] of ops.entries()) {
      const existing = await tx.query<{ workspace_id: string }>("SELECT workspace_id FROM db_row WHERE id = $1 FOR UPDATE", [op.id]);
      const current = existing.rows[0]?.workspace_id;
      if (current !== undefined && !(await isMember(tx, userId, current))) throw new WriteError(403, `ops[${i}]: not a member of the row's workspace`);
      const data = op.data ?? {};
      if (op.op === "DELETE") {
        changed += (await tx.query("DELETE FROM db_row WHERE id = $1", [op.id])).rowCount ?? 0;
      } else if (op.op === "PATCH" || current !== undefined) {
        // PATCH, or PUT of an existing row: update only the given editable columns.
        const cols = Object.keys(data).filter((k) => EDITABLE.has(k));
        if (op.op === "PUT" && data["workspace_id"] !== undefined && data["workspace_id"] !== current) {
          throw new WriteError(422, `ops[${i}]: a row can't move to another workspace`);
        }
        if (cols.length === 0) continue;
        const sets = cols.map((c, j) => `${c} = $${j + 2}`).join(", ");
        changed += (await tx.query(`UPDATE db_row SET ${sets}, updated_at = now() WHERE id = $1`, [op.id, ...cols.map((c) => data[c])])).rowCount ?? 0;
      } else {
        if (!(await isMember(tx, userId, data["workspace_id"]))) throw new WriteError(403, `ops[${i}]: not a member of the target workspace`);
        // Column names go into SQL, so only allowlisted ones, even if a caller skipped parseOps.
        const cols = Object.keys(data).filter((k) => CREATE.has(k));
        await tx.query(
          `INSERT INTO db_row (id, ${cols.join(", ")}) VALUES ($1, ${cols.map((_, j) => `$${j + 2}`).join(", ")})`,
          [op.id, ...cols.map((c) => data[c])],
        );
        changed += 1;
      }
    }
    await tx.query("COMMIT");
    return changed;
  } catch (error) {
    await tx.query("ROLLBACK");
    // Constraint violations (bad status, missing title, …) are the client's fault: 422, not 500.
    const code = (error as { code?: string }).code;
    if (code && /^23/.test(code)) throw new WriteError(422, `rejected by the database: ${(error as Error).message}`);
    throw error;
  } finally {
    tx.release();
  }
}

const MAX_BODY = 1_000_000;

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new WriteError(400, "body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new WriteError(400, "body must be JSON");
  }
}

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/**
 * POST /upload with a bearer token and { ops }. 200 applied · 400 malformed · 401 bad token ·
 * 403 not allowed · 422 rejected (the client should drop it) · 500 retry later.
 */
export function startWriteServer(pool: pg.Pool, port = 0): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/upload") return send(res, 404, { error: "not found" });
      const userId = verifyToken(bearer(req.headers.authorization)).sub;
      const changed = await applyOps(pool, userId, parseOps(await readJson(req)));
      send(res, 200, { changed });
    } catch (error) {
      // Replying before the request body was fully read leaves unread bytes on the socket; a keep-alive
      // client reusing that connection would hang, so close it instead.
      if (!req.complete) res.setHeader("connection", "close");
      if (error instanceof TokenError) send(res, 401, { error: error.message });
      else if (error instanceof WriteError) send(res, error.status, { error: error.message });
      else send(res, 500, { error: "internal error" });
    }
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
}
