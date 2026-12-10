import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type pg from "pg";
import { bearer, TokenError, verifyToken } from "../jwt.ts";
import { applyUpload, type Result } from "./apply.ts";
import { BadRequest, MAX_BODY_BYTES, parseUpload } from "./ops.ts";

/**
 * POST /sync/upload, the contract's endpoint: 200 with one result per operation for every authenticated,
 * well-formed request; 400 malformed; 401 no valid token; 5xx retry. (The product uses the session cookie;
 * the spike's bearer token stands in for it.)
 */
export type ServerOptions<R extends { opId: string } = Result> = {
  port?: number;
  /** Test hook, called after the transaction commits: "drop" destroys the socket, as a lost response. */
  afterCommit?: (userId: string, results: R[]) => "drop" | undefined;
  now?: () => number;
  /** Parses and applies a request body; M2's page writes by default, M3's database writes in src/m3/server.ts. */
  handle?: (pool: pg.Pool, userId: string, body: unknown, now: number) => Promise<R[]>;
};

const pageWrites = (pool: pg.Pool, userId: string, body: unknown, now: number): Promise<Result[]> => applyUpload(pool, userId, parseUpload(body), { now });

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BadRequest("body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest("body must be JSON");
  }
}

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export function startUploadServer<R extends { opId: string } = Result>(
  pool: pg.Pool,
  { port = 0, afterCommit, now = Date.now, handle = pageWrites as unknown as NonNullable<ServerOptions<R>["handle"]> }: ServerOptions<R> = {},
): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/sync/upload") return send(res, 404, { error: "not found" });
      if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) throw new BadRequest("JSON only");
      const userId = verifyToken(bearer(req.headers.authorization)).sub;
      const results = await handle(pool, userId, await readJson(req), now());
      if (afterCommit?.(userId, results) === "drop") return void res.destroy();
      send(res, 200, { results });
    } catch (error) {
      if (!req.complete) res.setHeader("connection", "close");
      if (error instanceof TokenError) send(res, 401, { error: error.message });
      else if (error instanceof BadRequest) send(res, 400, { error: error.message });
      else send(res, 500, { error: "internal error" });
    }
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const { port: bound } = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${bound}` });
    });
  });
}
