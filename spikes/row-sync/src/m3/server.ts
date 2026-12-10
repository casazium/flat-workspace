import type { Server } from "node:http";
import type pg from "pg";
import { startUploadServer, type ServerOptions } from "../m2/server.ts";
import { applyUpload, type Result } from "./apply.ts";
import { parseUpload } from "./ops.ts";

/** POST /sync/upload for database writes: M2's endpoint (status codes, body limit, token) with M3's parse and apply. */
export const databaseWrites = (pool: pg.Pool, userId: string, body: unknown, now: number): Promise<Result[]> => applyUpload(pool, userId, parseUpload(body), { now });

export const startDatabaseServer = (pool: pg.Pool, options: Omit<ServerOptions<Result>, "handle"> = {}): Promise<{ server: Server; url: string }> =>
  startUploadServer<Result>(pool, { ...options, handle: databaseWrites });
