import type { Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "../db.ts";
import { issueToken } from "../jwt.ts";
import { MAX_BODY_BYTES } from "./ops.ts";
import { startUploadServer } from "./server.ts";
import { insertTree, resetPages } from "./world.ts";

let db: pg.Client;
let pool: pg.Pool;
let http: { server: Server; url: string };
let dropNext = false;

beforeAll(async () => {
  db = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 2 });
  http = await startUploadServer(pool, {
    now: () => Date.UTC(2026, 11, 6),
    afterCommit: () => {
      if (!dropNext) return undefined;
      dropNext = false;
      return "drop";
    },
  });
  await seed(db, { rowsA: 0, rowsB: 0 });
});
afterAll(async () => {
  await new Promise((r) => http.server.close(r));
  await pool.end();
  await db.end();
});
beforeEach(async () => {
  await resetPages(db);
  await insertTree(db, { workspaceId: "ws-a", prefix: "a", count: 2 });
});

const op = (opId: string, title: unknown = "t") => ({ op: "PATCH", table: "page", id: "a-1", data: { title }, metadata: JSON.stringify({ opId, createdAt: Date.UTC(2026, 11, 6) }) });
const post = (body: unknown, { user = "alice" as string | null, type = "application/json", path = "/sync/upload", method = "POST" } = {}) =>
  fetch(`${http.url}${path}`, {
    method,
    headers: { "content-type": type, ...(user ? { authorization: `Bearer ${issueToken(user)}` } : {}) },
    ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });

describe("positive", () => {
  it("answers 200 with one result per operation", async () => {
    const res = await post({ installId: "i", ops: [op("o1"), op("o2", 5)] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [{ opId: "o1", status: "applied" }, { opId: "o2", status: "rejected:invalid" }] });
  });

  it("answers 200 even when everything is refused (another workspace's member)", async () => {
    const res = await post({ installId: "i", ops: [op("o1")] }, { user: "carol" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [{ opId: "o1", status: "rejected:not_found" }] });
  });
});

describe("negative", () => {
  it.each([
    ["no token", { installId: "i", ops: [op("o1")] }, { user: null }, 401],
    ["form post", "installId=i", { type: "application/x-www-form-urlencoded" }, 400],
    ["not JSON", "{", {}, 400],
    ["malformed upload", { installId: "i", ops: [] }, {}, 400],
    ["wrong path", {}, { path: "/upload" }, 404],
    ["wrong method", undefined, { method: "GET" }, 404],
  ] as const)("refuses %s", async (_label, body, init, status) => {
    expect((await post(body, init as never)).status).toBe(status);
  });

  it("refuses a body over the limit", async () => {
    const res = await post(`{"installId":"i","pad":"${"x".repeat(MAX_BODY_BYTES)}"}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "body too large" });
  });

  it("answers 500 when the database fails, so the client retries", async () => {
    const broken = new pg.Pool({ connectionString: databaseUrl().replace("spike-local-only", "wrong-password"), max: 1 });
    const other = await startUploadServer(broken);
    try {
      const res = await fetch(`${other.url}/sync/upload`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueToken("alice")}` },
        body: JSON.stringify({ installId: "i", ops: [op("o1")] }),
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal error" });
    } finally {
      await new Promise((r) => other.server.close(r));
      await broken.end();
    }
  });
});

describe("edge cases", () => {
  it("drops the response after committing when the hook says so, and the retry is a duplicate", async () => {
    dropNext = true;
    await expect(post({ installId: "i", ops: [op("o1")] })).rejects.toThrow();
    const res = await post({ installId: "i", ops: [op("o1")] });
    expect(await res.json()).toEqual({ results: [{ opId: "o1", status: "duplicate", originalStatus: "applied" }] });
  });

  it("accepts a JSON content type with parameters", async () => {
    expect((await post({ installId: "i", ops: [op("o1")] }, { type: "application/json; charset=utf-8" })).status).toBe(200);
  });
});
