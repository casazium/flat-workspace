import { testDatabase } from "@workspace/db/testing";
import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Session } from "../accounts.ts";
import { buildApp } from "../app.ts";
import { registerTrash } from "./route.ts";
import { TrashError } from "./trash.ts";

/** The trash's routes (decision 0164): what they take and answer, and who they answer as. The rules are in trash.test.ts. */
const db = await testDatabase();
const pool = db.pool;
const written: number[] = [];
let as: { userId: string; workspaceId: string } = { userId: "u_owner", workspaceId: "w" };
const app: FastifyInstance = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
app.setErrorHandler((error, _request, reply) => (error instanceof TrashError ? reply.status(error.status).send({ error: error.message, code: error.code }) : reply.status((error as { statusCode?: number }).statusCode ?? 500).send({ error: (error as Error).message })));
registerTrash(app, { pool, onRowsWritten: (n) => written.push(n), session: async () => ({ ...as, userName: "", workspaceName: "", role: "owner" }) as unknown as Session });
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(async () => {
  written.length = 0;
  as = { userId: "u_owner", workspaceId: "w" };
  await pool.query("DELETE FROM app.workspace");
  await pool.query(`DELETE FROM auth."user"`);
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w', 'W')");
  for (const [user, role] of [["u_owner", "owner"], ["u_mem", "member"]]) {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w', $1, $2)", [user, role]);
  }
  await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, title, trashed_at) VALUES ('p', 'w', NULL, 'a', 'Plan', now()), ('c', 'w', 'p', 'a', 'Child', now())");
});
const post = async (what: string, payload: unknown, headers: Record<string, string> = {}) => {
  const res = await app.inject({ method: "POST", url: `/api/trash/${what}`, payload: payload as object, headers });
  return [res.statusCode, res.json()] as const;
};
const markOf = async () => ((await post("look", { page: "p" }))[1] as { mark: string }).mark;
const left = async () => (await pool.query("SELECT id FROM app.page")).rowCount;

describe("positive", () => {
  it("looks at one page and at a whole trash, and deletes by the mark, telling the row sync how much went", async () => {
    const effects = { pages: 1, tables: 0, rows: 0, files: 0, breaks: [], moreBreaks: 0 };
    const mark = await markOf();
    expect(await post("look", { page: "p" })).toEqual([200, { ...effects, mark }]);
    expect(await post("look", { all: "workspace" })).toEqual([200, { ...effects, pages: 2, recent: 1, lines: [{ id: "p", title: "Plan", mark }] }]);
    expect(await post("look", { all: "private" })).toEqual([200, { ...effects, pages: 0, recent: 0, lines: [] }]);
    expect(written).toEqual([]);
    expect(await post("delete", { page: "p", mark }, { "x-changes-by": "u_owner" })).toEqual([200, { deleted: 2 }]);
    expect(await left()).toBe(0);
    expect(written).toEqual([2]);
    expect(await post("delete", { page: "p", mark })).toEqual([200, { deleted: 0 }]);
    expect(written).toEqual([2]);
  });
});

describe("negative", () => {
  it("refuses a tab still open as someone else", async () => {
    const mark = await markOf();
    for (const [what, body] of [["look", { page: "p" }], ["look", { all: "workspace" }], ["delete", { page: "p", mark }]] as const) {
      expect(await post(what, body, { "x-changes-by": "u_mem" }), what).toEqual([401, { error: "someone else is signed in on this browser", code: "forbidden" }]);
    }
    expect(await left()).toBe(2);
  });

  it("answers a refusal with its code, for the app to go by", async () => {
    expect((await post("delete", { page: "p", mark: "old" }))[1]).toMatchObject({ code: "changed" });
    const mark = await markOf();
    as = { ...as, userId: "u_mem" };
    expect(await post("look", { all: "workspace" })).toMatchObject([403, { code: "forbidden" }]);
    expect(await post("delete", { page: "p", mark })).toMatchObject([403, { code: "forbidden" }]);
    expect(await post("look", { page: "nope" })).toMatchObject([404, { code: "missing" }]);
    expect(await left()).toBe(2);
  });

  it("needs someone signed in, in the real app, and takes no access key", async () => {
    const real = buildApp({ pool, tokenSecret: "x".repeat(40), production: false, publicUrl: "http://localhost:5173", mail: { send: async () => {} } as never });
    try {
      for (const headers of [{}, { authorization: `Bearer fw_${"a".repeat(40)}` }] as Record<string, string>[]) {
        for (const what of ["look", "delete"]) {
          const res = await real.inject({ method: "POST", url: `/api/trash/${what}`, payload: what === "look" ? { page: "p" } : { page: "p", mark: "m" }, headers: { origin: "http://localhost:5173", ...headers } });
          expect(res.statusCode, what).toBe(401);
        }
      }
    } finally {
      await real.close();
    }
    expect(await left()).toBe(2);
  });
});

describe("edge cases", () => {
  it.each([
    ["look", {}],
    ["look", { page: "" }],
    ["look", { page: 3 }],
    ["look", { all: "everything" }],
    ["look", { page: "p", all: "workspace" }],
    ["delete", { page: "p" }],
    ["delete", { page: "p", mark: "" }],
    ["delete", { page: "p", mark: "m".repeat(101) }],
    ["delete", { page: "p", mark: "m", force: true }],
    ["delete", { all: "workspace", mark: "m" }],
  ])("refuses %s with %j", async (what, body) => {
    expect((await post(what, body))[0]).toBe(400);
    expect(await left()).toBe(2);
  });

  it("knows a user id that isn't plain letters", async () => {
    await pool.query(`UPDATE auth."user" SET email = 'x@example.test' WHERE id = 'u_owner'`);
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('ø/1', 'ø', 'o@example.test', true)`);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w', 'ø/1', 'admin')");
    as = { userId: "ø/1", workspaceId: "w" };
    expect((await post("look", { page: "p" }, { "x-changes-by": encodeURIComponent("ø/1") }))[0]).toBe(200);
  });
});
