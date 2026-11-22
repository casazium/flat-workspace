import type { Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "./db.ts";
import { issueToken } from "./jwt.ts";
import { PgBackend } from "./pg-backend.ts";
import { applyOps, parseOps, startWriteServer, WriteError, type Op } from "./writes.ts";

let client: pg.Client;
let pool: pg.Pool;
let backend: PgBackend;
let http: { server: Server; url: string };

beforeAll(async () => {
  client = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
  backend = new PgBackend(client);
  http = await startWriteServer(pool);
});
afterAll(async () => {
  await new Promise((r) => http.server.close(r));
  await pool.end();
  await client.end();
});
beforeEach(async () => {
  await seed(client, { rowsA: 20, rowsB: 5 });
});

const patch = (id: string, data: Record<string, unknown>): Op => ({ op: "PATCH", table: "db_row", id, data });
const post = (user: string | null, body: unknown, init: RequestInit = {}) =>
  fetch(`${http.url}/upload`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { authorization: `Bearer ${issueToken(user)}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init,
  });

describe("parseOps", () => {
  describe("positive", () => {
    it("accepts PUT, PATCH and DELETE on db_row", () => {
      const ops = parseOps({
        ops: [patch("r", { title: "x" }), { op: "DELETE", table: "db_row", id: "r" }, { op: "PUT", table: "db_row", id: "n", data: { title: "t", workspace_id: "ws-a" } }],
      });
      expect(ops.map((o) => o.op)).toEqual(["PATCH", "DELETE", "PUT"]);
    });
  });

  describe("negative", () => {
    it.each([
      [null, 400],
      [{}, 400],
      [{ ops: [] }, 400],
      [{ ops: [{ op: "MERGE", table: "db_row", id: "r", data: {} }] }, 400],
      [{ ops: [{ op: "PATCH", table: "member", id: "r", data: {} }] }, 422],
      [{ ops: [{ op: "PATCH", table: "db_row", id: "", data: {} }] }, 400],
      [{ ops: [{ op: "PATCH", table: "db_row", id: "r" }] }, 400],
      [{ ops: [{ op: "PATCH", table: "db_row", id: "r", data: [1] }] }, 400],
      [{ ops: [patch("r", { workspace_id: "ws-b" })] }, 422],
      [{ ops: [patch("r", { "title = 'x'; DROP TABLE db_row; --": 1 })] }, 422],
    ])("rejects %j with %s", (body, status) => {
      try {
        parseOps(body);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(WriteError);
        expect((e as WriteError).status).toBe(status);
      }
    });
  });

  describe("edge cases", () => {
    it("accepts exactly 1000 ops and refuses 1001", () => {
      const many = (n: number) => ({ ops: Array.from({ length: n }, (_, i) => patch(`r${i}`, { title: "t" })) });
      expect(parseOps(many(1000))).toHaveLength(1000);
      expect(() => parseOps(many(1001))).toThrow(/at most 1000/);
    });

    it("lets DELETE omit data, and PUT set workspace_id while PATCH can't", () => {
      expect(() => parseOps({ ops: [{ op: "DELETE", table: "db_row", id: "r" }] })).not.toThrow();
      expect(() => parseOps({ ops: [{ op: "PUT", table: "db_row", id: "r", data: { workspace_id: "ws-a" } }] })).not.toThrow();
    });

    it("refuses an id with whitespace or over 200 characters", () => {
      expect(() => parseOps({ ops: [patch("a b", {})] })).toThrow(/id must be/);
      expect(() => parseOps({ ops: [patch("x".repeat(201), {})] })).toThrow(/id must be/);
      expect(parseOps({ ops: [patch("x".repeat(200), {})] })).toHaveLength(1);
    });
  });
});

describe("applyOps", () => {
  describe("positive", () => {
    it("applies a member's edit and stamps updated_at", async () => {
      const before = await client.query("SELECT updated_at FROM db_row WHERE id = 'db-a-r1'");
      expect(await applyOps(pool, "bob", [patch("db-a-r1", { title: "renamed", priority: 3 })])).toBe(1);
      expect(await backend.row("db-a-r1")).toMatchObject({ title: "renamed", priority: 3 });
      const after = await client.query("SELECT updated_at FROM db_row WHERE id = 'db-a-r1'");
      expect(after.rows[0].updated_at.getTime()).toBeGreaterThanOrEqual(before.rows[0].updated_at.getTime());
    });

    it("creates a row with PUT and deletes one with DELETE", async () => {
      const put: Op = { op: "PUT", table: "db_row", id: "new-1", data: { workspace_id: "ws-a", database_id: "db-a", title: "New", status: "todo", priority: 1, position: 99 } };
      expect(await applyOps(pool, "alice", [put, { op: "DELETE", table: "db_row", id: "db-a-r2" }])).toBe(2);
      expect(await backend.row("new-1")).toMatchObject({ title: "New", workspace_id: "ws-a" });
      expect(await backend.row("db-a-r2")).toBeUndefined();
    });

    it("treats PUT of an existing row as an update of the given columns", async () => {
      await applyOps(pool, "alice", [{ op: "PUT", table: "db_row", id: "db-a-r3", data: { title: "via put", workspace_id: "ws-a" } }]);
      expect(await backend.row("db-a-r3")).toMatchObject({ title: "via put" });
    });
  });

  describe("negative", () => {
    it("refuses an edit to a workspace the user isn't in, and changes nothing", async () => {
      const before = await backend.row("db-b-r1");
      await expect(applyOps(pool, "alice", [patch("db-b-r1", { title: "hijacked" })])).rejects.toMatchObject({ status: 403 });
      expect(await backend.row("db-b-r1")).toEqual(before);
    });

    it("rolls back the whole batch when one op is refused", async () => {
      await expect(applyOps(pool, "alice", [patch("db-a-r1", { title: "first" }), patch("db-b-r1", { title: "second" })])).rejects.toMatchObject({ status: 403 });
      expect((await backend.row("db-a-r1"))?.title).not.toBe("first");
    });

    it("refuses creating a row in someone else's workspace", async () => {
      const put: Op = { op: "PUT", table: "db_row", id: "sneaky", data: { workspace_id: "ws-b", database_id: "db-b", title: "x", status: "todo", priority: 0, position: 0 } };
      await expect(applyOps(pool, "alice", [put])).rejects.toMatchObject({ status: 403 });
      expect(await backend.row("sneaky")).toBeUndefined();
    });

    it("turns a constraint violation into 422, not a crash", async () => {
      await expect(applyOps(pool, "alice", [patch("db-a-r1", { status: "lost" })])).rejects.toMatchObject({ status: 422 });
      await expect(applyOps(pool, "alice", [patch("db-a-r1", { priority: 9 })])).rejects.toMatchObject({ status: 422 });
    });

    it("refuses moving a row to another workspace with PUT", async () => {
      await expect(applyOps(pool, "alice", [{ op: "PUT", table: "db_row", id: "db-a-r1", data: { workspace_id: "ws-b" } }])).rejects.toMatchObject({ status: 422 });
    });

    it("rethrows unexpected errors (they become 500 and the client retries)", async () => {
      await expect(applyOps(pool, "alice", [patch("db-a-r1", { priority: "not a number" })])).rejects.not.toBeInstanceOf(WriteError);
    });
  });

  describe("edge cases", () => {
    it("is idempotent: deleting twice and patching a missing row change nothing, without error", async () => {
      const del: Op = { op: "DELETE", table: "db_row", id: "db-a-r4" };
      expect(await applyOps(pool, "alice", [del])).toBe(1);
      expect(await applyOps(pool, "alice", [del])).toBe(0);
      expect(await applyOps(pool, "alice", [patch("does-not-exist", { title: "x" })])).toBe(0);
    });

    it("skips a PUT of an existing row with no editable columns", async () => {
      expect(await applyOps(pool, "alice", [{ op: "PUT", table: "db_row", id: "db-a-r5", data: { workspace_id: "ws-a" } }])).toBe(0);
    });

    it("stores quotes, SQL-looking text and Unicode in values literally", async () => {
      const title = "Robert'); DROP TABLE db_row; -- 👩‍💻 שלום";
      await applyOps(pool, "alice", [patch("db-a-r6", { title })]);
      expect((await backend.row("db-a-r6"))?.title).toBe(title);
    });

    it("applies later ops in a batch on top of earlier ones (last write in the batch wins)", async () => {
      await applyOps(pool, "alice", [patch("db-a-r7", { title: "one" }), patch("db-a-r7", { title: "two" })]);
      expect((await backend.row("db-a-r7"))?.title).toBe("two");
    });

    it("drops non-allowlisted columns even when parseOps was skipped", async () => {
      await applyOps(pool, "alice", [{ op: "PUT", table: "db_row", id: "raw", data: { workspace_id: "ws-a", database_id: "db-a", title: "t", status: "todo", priority: 0, position: 0, updated_at: "1999-01-01" } }]);
      const { rows } = await client.query("SELECT extract(year FROM updated_at) AS y FROM db_row WHERE id = 'raw'");
      expect(Number(rows[0].y)).toBeGreaterThan(2000);
    });

    it("refuses a write right after the user's membership is removed", async () => {
      await backend.removeMember("ws-a", "bob");
      await expect(applyOps(pool, "bob", [patch("db-a-r1", { title: "too late" })])).rejects.toMatchObject({ status: 403 });
    });
  });
});

describe("write server", () => {
  describe("positive", () => {
    it("applies an authenticated upload", async () => {
      const res = await post("alice", { ops: [patch("db-a-r1", { title: "over http" })] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ changed: 1 });
      expect((await backend.row("db-a-r1"))?.title).toBe("over http");
    });
  });

  describe("negative", () => {
    it("401s a missing or forged token", async () => {
      expect((await post(null, { ops: [patch("db-a-r1", { title: "x" })] })).status).toBe(401);
      const forged = await fetch(`${http.url}/upload`, { method: "POST", headers: { authorization: "Bearer a.b.c" }, body: "{}" });
      expect(forged.status).toBe(401);
    });

    it("403s a write to another workspace, 422s a bad value, 400s malformed JSON", async () => {
      expect((await post("alice", { ops: [patch("db-b-r1", { title: "x" })] })).status).toBe(403);
      expect((await post("alice", { ops: [patch("db-a-r1", { status: "lost" })] })).status).toBe(422);
      expect((await post("alice", "{not json")).status).toBe(400);
    });

    it("404s other paths and methods", async () => {
      expect((await fetch(`${http.url}/upload`)).status).toBe(404);
      expect((await fetch(`${http.url}/other`, { method: "POST" })).status).toBe(404);
    });

    it("500s an unexpected failure, without leaking details", async () => {
      const res = await post("alice", { ops: [patch("db-a-r1", { priority: "x" })] });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal error" });
    });
  });

  describe("edge cases", () => {
    it("refuses a body over 1 MB", async () => {
      const res = await post("alice", { ops: [patch("db-a-r1", { title: "x".repeat(1_100_000) })] });
      expect(res.status).toBe(400);
    });

    it("refuses an empty body", async () => {
      expect((await post("alice", "")).status).toBe(400);
    });

    it("closes the connection after refusing an oversized body, so the next request doesn't hang", async () => {
      const big = await post("alice", { ops: [patch("db-a-r1", { title: "x".repeat(1_100_000) })] });
      expect(big.status).toBe(400);
      expect(big.headers.get("connection")).toBe("close");
      const next = await post("alice", { ops: [patch("db-a-r1", { title: "after big" })] });
      expect(next.status).toBe(200);
    });

    it("keeps the connection open after a fully read request", async () => {
      const res = await post("alice", "");
      expect(res.headers.get("connection")).not.toBe("close");
    });
  });
});
