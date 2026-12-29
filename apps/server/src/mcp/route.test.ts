import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { testDatabase } from "@workspace/db/testing";
import { memberAccess } from "@workspace/sync/access";
import { startPageServer, type PageServer } from "@workspace/sync/server";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { syncBodies } from "../imports/bodies.ts";
import { memoryTransport } from "../mail.ts";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { makeToken, TOKEN_CALLS, WORKSPACE_CALLS } from "../tokens/tokens.ts";
import { callerOfToken, headersFor, MCP_BODY_LIMIT, noteName } from "./route.ts";
import { MCP_TOOLS, runTool, toolsFor } from "./tools.ts";

/**
 * The MCP server (M6 PR 3b, decision 0084), through the official SDK's own client in both protocol eras, against
 * Postgres and a real page service: the token is the only way in and is checked on every request; a token's level
 * decides its tools; pages and rows change as its person; refusals never say whether a page exists.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:4320";
let app: FastifyInstance;
let sync: PageServer;
let base: URL;

let n = 0;
type World = { ws: string; ann: string; ben: string; gus: string; tokenFor: (userId: string, level?: "read" | "write" | "trash", name?: string) => Promise<string> };
async function world(mcpOn = true): Promise<World> {
  const ws = `w_mcp_${++n}`;
  const people = { ann: `ann_m${n}`, ben: `ben_m${n}`, gus: `gus_m${n}` };
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Studio')", [ws]);
  for (const [who, id] of Object.entries(people)) {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', true)`, [id, who]);
    await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2)", [id, who]);
  }
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest')", [ws, people.ann, people.ben, people.gus]);
  await pool.query("INSERT INTO app.ai_setting (workspace_id, mcp_enabled) VALUES ($1, true)", [ws]);
  const tokenFor = async (userId: string, level: "read" | "write" | "trash" = "trash", name = "Laptop") => {
    const role = (await pool.query<{ role: "owner" | "member" }>("SELECT role FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2", [ws, userId])).rows[0]!.role;
    return (await makeToken(pool, { userId, workspaceId: ws, role }, { name, level })).token;
  };
  if (!mcpOn) await pool.query("UPDATE app.ai_setting SET mcp_enabled = false WHERE workspace_id = $1", [ws]);
  return { ws, ...people, tokenFor };
}

/** The SDK's client with a token: 2025's handshake, or pinned to the 2026-07-28 revision. */
async function connect(token: string, era: "legacy" | "modern" = "modern") {
  const client = new Client({ name: "test", version: "1" }, era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {});
  await client.connect(new StreamableHTTPClientTransport(base, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
type Called = { isError?: boolean; content: Array<{ type: string; text?: string }> };
const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as Called;
const text = (r: Called) => r.content.map((c) => c.text ?? "").join("");
const data = <T = Record<string, unknown>>(r: Called) => {
  expect(r.isError ?? false, text(r)).toBe(false);
  return JSON.parse(text(r)) as T;
};
/** A raw POST to /mcp, for what a client library would never send. */
const post = (headers: Record<string, string>, payload: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) =>
  app.inject({ method: "POST", url: "/mcp", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, payload: payload as object });
const resetCounts = () => pool.query("DELETE FROM app.api_call_count");

beforeAll(async () => {
  sync = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5 });
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail: memoryTransport(), bodies: syncBodies({ url: sync.url, secret: DEV_SECRET, timeoutMs: 10_000 }) });
  await app.listen({ port: 0, host: "127.0.0.1" });
  base = new URL(`http://127.0.0.1:${(app.server.address() as { port: number }).port}/mcp`);
});
beforeEach(resetCounts);
afterAll(async () => {
  await app.close();
  await sync.stop();
  await db.drop();
});

describe("positive", () => {
  it.each(["modern", "legacy"] as const)("a %s client lists the tools, makes a page, reads it back, and the change is the token's in history", async (era) => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write", "Claude Code"), era);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(toolsFor("write").map((t) => t.name));
    expect(names).not.toContain("trash_page");
    expect(data(await call(client, "whoami"))).toMatchObject({ user: { id: w.ben }, workspace: { id: w.ws, name: "Studio" }, role: "member", level: "write" });
    const made = data<{ pageId: string; changed: unknown[] }>(await call(client, "create_page", { title: "Notes", markdown: "Hello **there**", idempotencyKey: `k_${era}_1234` }));
    const read = data<{ page: { id: string; title: string }; markdown: string }>(await call(client, "get_page", { pageId: made.pageId }));
    expect(read.page).toMatchObject({ id: made.pageId, title: "Notes" });
    expect(read.markdown).toContain("Hello **there**");
    // Added through the page service as the person, kept as the token's in page history and the activity list.
    data(await call(client, "append_to_page", { pageId: made.pageId, markdown: "More" }));
    expect((await pool.query("SELECT kind, note FROM page_bodies.page_history WHERE page_id = $1 AND kind = 'agent'", [made.pageId])).rows.at(-1)).toMatchObject({
      note: { via: "mcp", name: "Claude Code" },
    });
    expect((await pool.query("SELECT user_id, via, token_name, action FROM app.agent_action WHERE page_id = $1", [made.pageId])).rows).toEqual([
      { user_id: w.ben, via: "mcp", token_name: "Claude Code", action: "create_page" },
    ]);
    await client.close();
  });

  it("adds after a block named by id and hash, replaces a run of blocks, and refuses a hash that's out of date", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write"));
    const { pageId } = data<{ pageId: string }>(await call(client, "create_page", { title: "Plan", markdown: "One\n\nTwo" }));
    type Read = { markdown: string; blocks: Array<{ id: string; hash: string }> };
    const before = data<Read>(await call(client, "get_page", { pageId }));
    const [one, two] = before.blocks;
    data(await call(client, "append_to_page", { pageId, markdown: "Between", after: one!.id, hash: one!.hash }));
    expect(data<Read>(await call(client, "get_page", { pageId })).markdown).toMatch(/One\s+Between\s+Two/);
    data(await call(client, "update_page", { pageId, from: two!.id, to: two!.id, hashes: [two!.hash], markdown: "Deux" }));
    const after = data<Read>(await call(client, "get_page", { pageId }));
    expect(after.markdown).toMatch(/One\s+Between\s+Deux/);
    expect(after.markdown).not.toContain("Two");
    const stale = await call(client, "update_page", { pageId, from: one!.id, to: one!.id, hashes: ["0000000000000000"], markdown: "No" });
    expect([stale.isError, text(stale)]).toEqual([true, "the page changed since it was read; read it again"]);
    // Listing shows the page, by cursor.
    expect(data<{ pages: Array<{ id: string }>; next: string | null }>(await call(client, "list_pages", {})).pages.map((p) => p.id)).toContain(pageId);
    await client.close();
  });

  it("a read token sees only the readers; a trash token sees every tool and can trash", async () => {
    const w = await world();
    const reader = await connect(await w.tokenFor(w.ben, "read"));
    expect((await reader.listTools()).tools.map((t) => t.name)).toEqual(["whoami", "search", "list_pages", "get_page", "get_database", "get_rows", "summarize_rows"]);
    expect((await reader.listTools()).tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations.openWorldHint === false)).toBe(true);
    const trasher = await connect(await w.tokenFor(w.ann, "trash"));
    const all = (await trasher.listTools()).tools;
    expect(all.map((t) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
    expect(all.find((t) => t.name === "trash_page")!.annotations).toMatchObject({ destructiveHint: true, openWorldHint: false });
    const { pageId } = data<{ pageId: string }>(await call(trasher, "create_page", { title: "Old", markdown: "x" }));
    expect(data(await call(trasher, "trash_page", { pageId, idempotencyKey: "trash_key_1" }))).toEqual({ pageId });
    expect((await pool.query("SELECT trashed_at IS NOT NULL AS trashed FROM app.page WHERE id = $1", [pageId])).rows[0]).toEqual({ trashed: true });
    await reader.close();
    await trasher.close();
  });

  it("answers JSON with no-store, never sets a cookie or CORS header, and counts each request against the token and the workspace", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    const res = await post({ authorization: `Bearer ${token}` }, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
    expect(res.statusCode, res.body).toBe(200);
    // The name an AI client shows for this server (decision 0091).
    expect(res.body).toContain('"serverInfo":{"name":"decklepad"');
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await pool.query("SELECT kind, calls FROM app.api_call_count ORDER BY kind")).rows).toEqual([
      { kind: "token", calls: 1 },
      { kind: "workspace", calls: 1 },
    ]);
  });

  it("accepts a request from the app's own origin", async () => {
    const w = await world();
    const res = await post({ authorization: `Bearer ${await w.tokenFor(w.ben, "read")}`, origin: ORIGIN }, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
    });
    expect(res.statusCode, res.body).toBe(200);
  });
});

describe("negative", () => {
  it("no token, a malformed one, an unknown one and a revoked one all get the same 401 with a Bearer challenge", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    await pool.query("UPDATE app.api_token SET revoked_at = now() WHERE user_id = $1", [w.ben]);
    const answers = await Promise.all([
      post({}),
      post({ authorization: "Bearer nope" }),
      post({ authorization: `Bearer fw_${"A".repeat(43)}` }),
      // A connected app's access token nobody was given (M6 PR 4a).
      post({ authorization: `Bearer fwo_${"A".repeat(43)}` }),
      post({ authorization: `Bearer ${token}` }),
      post({ authorization: `Basic ${Buffer.from(`x:${token}`).toString("base64")}` }),
    ]);
    const challenge = 'Bearer realm="mcp", resource_metadata="http://localhost:4320/.well-known/oauth-protected-resource/mcp", scope="read write"';
    for (const [i, res] of answers.entries()) {
      expect(res.statusCode).toBe(401);
      // Where to sign in, always; that the token isn't valid, only when one was sent (RFC 6750 §3.1).
      expect(res.headers["www-authenticate"]).toBe(i === 0 ? challenge : `${challenge}, error="invalid_token"`);
      expect(res.json()).toEqual({ error: "this token isn't valid: it may have been revoked or have expired, or its person may have left the workspace" });
      expect(res.body).not.toContain(token);
    }
    // Nothing is counted for a token that isn't valid.
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_call_count")).rows[0].n).toBe(0);
  });

  it("a session cookie alone, without a token, is refused", async () => {
    const res = await post({ cookie: "better-auth.session_token=anything" });
    expect(res.statusCode).toBe(401);
  });

  it("refuses a page from another site before looking at the token", async () => {
    const w = await world();
    const res = await post({ authorization: `Bearer ${await w.tokenFor(w.ben, "read")}`, origin: "https://evil.example" });
    expect([res.statusCode, res.json()]).toEqual([403, { error: "requests from other sites aren't accepted" }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_call_count")).rows[0].n).toBe(0);
    // `null` (a sandboxed page or a file) is another site too.
    expect((await post({ authorization: "Bearer x", origin: "null" })).statusCode).toBe(403);
  });

  it("with MCP off, every token of the workspace gets 403; turned back on, it works again", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    await pool.query("UPDATE app.ai_setting SET mcp_enabled = false WHERE workspace_id = $1", [w.ws]);
    const res = await post({ authorization: `Bearer ${token}` });
    expect([res.statusCode, res.json()]).toEqual([403, { error: "MCP is off in this workspace" }]);
    await pool.query("UPDATE app.ai_setting SET mcp_enabled = true WHERE workspace_id = $1", [w.ws]);
    const client = await connect(token);
    expect(data(await call(client, "whoami"))).toMatchObject({ level: "read" });
    await client.close();
  });

  it("a removed member's token stops at the next request, even mid-conversation", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write"));
    expect(data(await call(client, "whoami"))).toMatchObject({ role: "member" });
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [w.ws, w.ben]);
    await expect(call(client, "whoami")).rejects.toThrow(/this token isn.t valid/);
    await client.close().catch(() => undefined);
  });

  it("over the token's limit: 429 with Retry-After, and the workspace's share isn't used up by the refusals", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    await pool.query("INSERT INTO app.api_call_count (kind, id, minute, calls) SELECT 'token', id, date_trunc('minute', now(), 'UTC'), $2 FROM app.api_token WHERE user_id = $1", [w.ben, TOKEN_CALLS]);
    const res = await post({ authorization: `Bearer ${token}` });
    expect(res.statusCode).toBe(429);
    const retry = Number(res.headers["retry-after"]);
    expect(Number.isInteger(retry) && retry >= 1 && retry <= 60).toBe(true);
    expect(res.json()).toEqual({ error: `this token made more than ${TOKEN_CALLS} calls this minute` });
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_call_count WHERE kind = 'workspace'")).rows[0].n).toBe(0);
  });

  it("over the workspace's limit: 429 with Retry-After for a token that hasn't called at all", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ann, "read");
    await pool.query("INSERT INTO app.api_call_count (kind, id, minute, calls) VALUES ('workspace', $1, date_trunc('minute', now(), 'UTC'), $2)", [w.ws, WORKSPACE_CALLS]);
    const res = await post({ authorization: `Bearer ${token}` });
    expect([res.statusCode, res.json()]).toEqual([429, { error: `this workspace's tokens made more than ${WORKSPACE_CALLS} calls this minute` }]);
    expect(res.headers["retry-after"]).toMatch(/^\d+$/);
  });

  it("a batch is refused before it's counted, so one request can't carry a hundred calls", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    const one = { jsonrpc: "2.0", method: "tools/call", params: { name: "whoami", arguments: {} } };
    const res = await post({ authorization: `Bearer ${token}` }, Array.from({ length: 100 }, (_, i) => ({ ...one, id: i })));
    expect([res.statusCode, res.json()]).toEqual([400, { error: "batches aren't accepted: send one request at a time" }]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_call_count")).rows[0].n).toBe(0);
    expect((await post({ authorization: `Bearer ${token}` }, [])).statusCode).toBe(400);
  });

  it("subscriptions aren't offered: listen is refused, and no server advertises tool-list changes", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    const res = await post({ authorization: `Bearer ${token}` }, { jsonrpc: "2.0", id: 1, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true } } });
    expect([res.statusCode, res.json()]).toEqual([400, { error: "subscriptions aren't offered here" }]);
    const client = await connect(token, "legacy");
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(false);
    await client.close();
  });

  it("GET and DELETE get 405 with Allow: POST", async () => {
    for (const method of ["GET", "DELETE"] as const) {
      const res = await app.inject({ method, url: "/mcp" });
      expect([res.statusCode, res.headers["allow"]]).toEqual([405, "POST"]);
    }
  });

  it("a page the person can't reach and one that doesn't exist get the same refusal, as a tool error", async () => {
    const w = await world();
    const owner = await connect(await w.tokenFor(w.ann, "write"));
    const { pageId } = data<{ pageId: string }>(await call(owner, "create_page", { title: "Mine", markdown: "secret", private: true }));
    const member = await connect(await w.tokenFor(w.ben, "write"));
    const hidden = await call(member, "get_page", { pageId });
    const missing = await call(member, "get_page", { pageId: "p_nothing_here" });
    expect([hidden.isError, text(hidden)]).toEqual([true, "that page doesn't exist or can't be reached"]);
    expect(text(missing)).toBe(text(hidden));
    expect(text(await call(member, "append_to_page", { pageId, markdown: "x" }))).toBe("that page doesn't exist or can't be changed");
    await owner.close();
    await member.close();
  });

  it("a read token can't call a writer, even naming it directly; arguments outside the schema are refused before anything runs", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "read"));
    // Not on a read token's list, so there's no such tool for it at all.
    await expect(call(client, "create_page", { title: "x", markdown: "y" })).rejects.toThrow("Tool create_page not found");
    expect((await pool.query("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [w.ws])).rows[0].n).toBe(0);
    const writer = await connect(await w.tokenFor(w.ben, "write"));
    for (const args of [{ title: "x" }, { title: "x", markdown: "y", extra: 1 }, { title: 5, markdown: "y" }, { title: "x", markdown: "y", idempotencyKey: "short" }]) {
      const res = await call(writer, "create_page", args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
      expect(text(res)).toMatch(/^Input validation error/);
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [w.ws])).rows[0].n).toBe(0);
    // A block to go after needs its hash too, refused by the schema rather than later.
    const after = await call(writer, "append_to_page", { pageId: "p_any", markdown: "y", after: "b_any" });
    expect([after.isError, text(after)]).toEqual([true, expect.stringMatching(/^Input validation error.*hash/s)]);
    await client.close();
    await writer.close();
  });

  it("a request body over the limit is refused, and a body that isn't JSON gets 415", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    const big = await post({ authorization: `Bearer ${token}` }, { jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(MCP_BODY_LIMIT) } });
    expect(big.statusCode).toBe(413);
    const form = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" }, payload: "hello" });
    expect(form.statusCode).toBe(415);
  });

  it("an unexpected failure in a tool is a tool error that says nothing more, and is logged", async () => {
    const w = await world();
    const broken = { pool: { query: async () => Promise.reject(new Error("connection details: password=hunter2")) } as never, bodies: undefined };
    const caller = callerOfToken({ tokenId: "tok_x", tokenName: "x", userId: w.ben, workspaceId: w.ws, role: "member", level: "read" });
    await expect(runTool(broken, caller, "whoami", {})).rejects.toThrow(/hunter2/);
    // Through the server, the same failure says nothing of it.
    const { serverFor } = await import("./tools.ts");
    const seen: string[] = [];
    const server = serverFor(broken, caller, "1", (tool) => seen.push(tool));
    const { InMemoryTransport } = await import("@modelcontextprotocol/server");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    const res = (await client.callTool({ name: "whoami", arguments: {} })) as Called;
    expect([res.isError, text(res)]).toEqual([true, "Something went wrong on the server; nothing more is known. Try again shortly."]);
    expect(seen).toEqual(["whoami"]);
    await client.close();
  });
});

describe("negative: the server's own failures", () => {
  /** The app over a pool that fails the queries a test names, as a lost database would. */
  async function failing(match: RegExp) {
    const logged: string[] = [];
    const wrapped = new Proxy(pool, {
      get: (target, prop, receiver) =>
        prop === "query"
          ? (sql: unknown, ...rest: unknown[]) =>
              typeof sql === "string" && match.test(sql) ? Promise.reject(new Error("password=hunter2 lost")) : (target.query as (...a: unknown[]) => unknown).call(target, sql, ...rest)
          : Reflect.get(target, prop, receiver),
    });
    const other = buildApp({
      pool: wrapped,
      tokenSecret: DEV_SECRET,
      production: false,
      publicUrl: ORIGIN,
      mail: memoryTransport(),
      logger: { level: "warn", stream: { write: (line: string) => void logged.push(line) } },
    });
    await other.listen({ port: 0, host: "127.0.0.1" });
    return { other, logged, url: new URL(`http://127.0.0.1:${(other.server.address() as { port: number }).port}/mcp`) };
  }

  it("a tool that fails unexpectedly answers a tool error that says nothing of why, and the failure is logged", async () => {
    const w = await world();
    const { other, logged, url } = await failing(/JOIN app\.workspace w ON w\.id = m\.workspace_id/);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${await w.tokenFor(w.ben, "read")}` } } }));
    const res = await call(client, "whoami");
    expect([res.isError, text(res)]).toEqual([true, "Something went wrong on the server; nothing more is known. Try again shortly."]);
    expect(logged.some((l) => l.includes("mcp: a tool failed") && l.includes('"tool":"whoami"'))).toBe(true);
    await client.close();
    await other.close();
  });

  it("a token check that fails unexpectedly is a 500 that doesn't say why", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    const { other } = await failing(/FROM app\.api_token t/);
    const res = await other.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("hunter2");
    await other.close();
  });

  it("a body that isn't a JSON-RPC message is refused by the SDK, and reported", async () => {
    const w = await world();
    const res = await post({ authorization: `Bearer ${await w.tokenFor(w.ben, "read")}` }, { hello: "there" });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
  });
});

describe("edge cases", () => {
  it("a token's name that's long in UTF-16 is cut for history at a character boundary, never splitting one", () => {
    expect(noteName("Laptop")).toBe("Laptop");
    const emoji = "🔑".repeat(100);
    expect(noteName(emoji)).toBe("🔑".repeat(50));
    expect(noteName(`a${"🔑".repeat(50)}`)).toBe(`a${"🔑".repeat(49)}`);
    expect(noteName(emoji).isWellFormed()).toBe(true);
  });

  it("a write through a token named with emoji is kept with its name cut, not refused", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write", "🔑".repeat(60)));
    const { pageId } = data<{ pageId: string }>(await call(client, "create_page", { title: "Keys", markdown: "x" }));
    data(await call(client, "append_to_page", { pageId, markdown: "y" }));
    expect((await pool.query("SELECT token_name FROM app.agent_action WHERE page_id = $1", [pageId])).rows[0].token_name).toBe("🔑".repeat(50));
    await client.close();
  });

  it("the same write sent twice with one key is made once; without a key, twice", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write"));
    const first = data<{ pageId: string }>(await call(client, "create_page", { title: "Once", markdown: "x", idempotencyKey: "same_key_12" }));
    const again = data<{ pageId: string }>(await call(client, "create_page", { title: "Once", markdown: "x", idempotencyKey: "same_key_12" }));
    expect(again.pageId).toBe(first.pageId);
    data(await call(client, "create_page", { title: "Twice", markdown: "x" }));
    data(await call(client, "create_page", { title: "Twice", markdown: "x" }));
    expect((await pool.query("SELECT title, count(*)::int AS n FROM app.page WHERE workspace_id = $1 GROUP BY title ORDER BY title", [w.ws])).rows).toEqual([
      { title: "Once", n: 1 },
      { title: "Twice", n: 2 },
    ]);
    await client.close();
  });

  it("the token's level can't be raised: a write token is still refused a trash tool by name", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ann, "write"));
    const { pageId } = data<{ pageId: string }>(await call(client, "create_page", { title: "Keep", markdown: "x" }));
    await expect(call(client, "trash_page", { pageId })).rejects.toThrow("Tool trash_page not found");
    expect((await pool.query("SELECT trashed_at FROM app.page WHERE id = $1", [pageId])).rows[0].trashed_at).toBeNull();
    // And the tool runner itself refuses below the level, whatever lists a client was shown.
    const caller = callerOfToken({ tokenId: "tok_w", tokenName: "w", userId: w.ann, workspaceId: w.ws, role: "owner", level: "write" });
    await expect(runTool({ pool, bodies: undefined }, caller, "trash_page", { pageId })).rejects.toMatchObject({ code: "level" });
    await expect(runTool({ pool, bodies: undefined }, caller, "no_such_tool", {})).rejects.toMatchObject({ code: "invalid" });
    await client.close();
  });

  it("move_page and the row tools work through a write token, and trash_row through a trash token", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ann, "trash"));
    const parent = data<{ pageId: string }>(await call(client, "create_page", { title: "Parent", markdown: "" })).pageId;
    const child = data<{ pageId: string }>(await call(client, "create_page", { title: "Child", markdown: "" })).pageId;
    expect(data(await call(client, "move_page", { pageId: child, parentId: parent }))).toEqual({ pageId: child });
    expect((await pool.query("SELECT parent_id FROM app.page WHERE id = $1", [child])).rows[0].parent_id).toBe(parent);
    expect(data(await call(client, "move_page", { pageId: child }))).toEqual({ pageId: child });
    expect(data(await call(client, "rename_page", { pageId: child, title: "Renamed" }))).toEqual({ pageId: child });
    expect((await pool.query("SELECT title FROM app.page WHERE id = $1", [child])).rows[0].title).toBe("Renamed");
    expect((await call(client, "rename_page", { pageId: child, title: "" })).isError).toBe(true);
    expect((await pool.query("SELECT parent_id FROM app.page WHERE id = $1", [child])).rows[0].parent_id).toBeNull();
    // A database, made as the person's device would, then rows through the tools.
    const dbId = `d_mcp_${w.ws}`;
    const ops = [{ op: "PUT" as const, table: "page" as const, id: dbId, data: { workspace_id: w.ws, parent_id: null, scope: "workspace", title: "Tasks", sort_key: "m", kind: "database" } }];
    const { results } = await applyUpload(pool, w.ann, { installId: "seed", ops: ops.map((o, i) => ({ ...o, opId: `seed.${w.ws}.${i}`, createdAt: Date.now(), hash: hashOp(o) }) as Op) });
    expect(results.map((r) => r.status)).toEqual(["applied"]);
    expect(data<{ pages: Array<{ id: string; kind: string }> }>(await call(client, "list_pages")).pages.filter((p) => p.kind === "database").map((p) => p.id)).toEqual([dbId]);
    const { rowId } = data<{ rowId: string }>(await call(client, "create_row", { databaseId: dbId, title: "One" }));
    expect(data(await call(client, "update_row", { rowId, title: "Uno" }))).toEqual({ rowId });
    expect(data<{ database: { id: string; title: string } }>(await call(client, "get_database", { databaseId: dbId })).database).toEqual({ id: dbId, title: "Tasks" });
    expect(data<{ rows: Array<{ id: string; title: string }>; next: string | null }>(await call(client, "get_rows", { databaseId: dbId }))).toMatchObject({ rows: [{ id: rowId, title: "Uno" }], next: null });
    // Plain numbers alone: a connected app's own style isn't known (decision 0169).
    const summary = data<{ all: object; writing?: string }>(await call(client, "summarize_rows", { databaseId: dbId }));
    expect(summary).toMatchObject({ database: { id: dbId, title: "Tasks" }, all: { rows: 1 } });
    expect([summary.all, summary.writing]).toEqual([{ rows: 1 }, undefined]);
    expect((await call(client, "summarize_rows", { databaseId: dbId, property: "Nothing" })).isError).toBe(true);
    expect(data<{ results: unknown[] }>(await call(client, "search", { query: "Uno" }))).toHaveProperty("results");
    expect((await pool.query("SELECT title FROM app.page WHERE id = $1", [rowId])).rows[0].title).toBe("Uno");
    expect(data(await call(client, "trash_row", { rowId }))).toEqual({ rowId });
    expect((await pool.query("SELECT trashed_at IS NOT NULL AS trashed FROM app.page WHERE id = $1", [rowId])).rows[0].trashed).toBe(true);
    await client.close();
  });

  it("an Origin with a different port or scheme from the app's is another site", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    for (const origin of ["http://localhost:4321", "https://localhost:4320", "http://localhost:4320.evil.example"]) {
      expect((await post({ authorization: `Bearer ${token}`, origin })).statusCode, origin).toBe(403);
    }
  });

  it("the SDK gets the request's headers without the token, the cookie, or what describes the connection", () => {
    const passed = headersFor({
      authorization: "Bearer fw_secret",
      cookie: "a=b",
      host: "example.test",
      connection: "keep-alive",
      "keep-alive": "timeout=5",
      "transfer-encoding": "chunked",
      "content-length": "99",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      "x-several": ["a", "b"],
      "x-missing": undefined,
    });
    expect([...passed.keys()].sort()).toEqual(["accept", "content-type", "mcp-protocol-version", "x-several"]);
    expect(passed.get("x-several")).toBe("a,b");
  });

  it("a chunked request with connection headers is served: what describes the connection isn't passed on", async () => {
    const w = await world();
    const res = await post(
      { authorization: `Bearer ${await w.tokenFor(w.ben, "read")}`, "transfer-encoding": "chunked", connection: "keep-alive", "keep-alive": "timeout=5" },
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } },
    );
    expect(res.statusCode, res.body).toBe(200);
  });

  it("a client that goes away before its answer doesn't break the next one", async () => {
    const w = await world();
    const token = await w.tokenFor(w.ben, "read");
    const gone = new AbortController();
    const request = fetch(base, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } }),
      signal: gone.signal,
    });
    gone.abort();
    await expect(request).rejects.toThrow();
    const client = await connect(token);
    expect(data(await call(client, "whoami"))).toMatchObject({ level: "read" });
    await client.close();
  });

  it("a notification is accepted with 202 and counted like any request", async () => {
    const w = await world();
    const res = await post({ authorization: `Bearer ${await w.tokenFor(w.ben, "read")}` }, { jsonrpc: "2.0", method: "notifications/initialized" });
    expect(res.statusCode).toBe(202);
    expect((await pool.query("SELECT calls FROM app.api_call_count WHERE kind = 'token'")).rows).toEqual([{ calls: 1 }]);
  });
});

describe("a database through /mcp", () => {
  const CSV = "Name,City,Score\nAda,Oslo,3\nBo,Bergen,4";
  const rowsIn = async (ws: string) => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [ws])).rows[0]!.n;

  it("positive: is made whole, read back by its id, made once for one key, and recorded with the token's name", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write", "Claude Code"));
    const args = { title: "People", csv: CSV, idempotencyKey: "same_table_1" };
    const made = data<{ databaseId: string }>(await call(client, "create_database", args));
    expect(data(await call(client, "create_database", args))).toEqual(made);
    expect(data(await call(client, "get_database", { databaseId: made.databaseId }))).toMatchObject({ database: { title: "People" }, properties: [{ name: "City", type: "text" }, { name: "Score", type: "number" }] });
    expect(data<{ rows: Array<{ title: string }> }>(await call(client, "get_rows", { databaseId: made.databaseId })).rows.map((r) => r.title)).toEqual(["Ada", "Bo"]);
    expect(await rowsIn(w.ws)).toBe(3);
    expect((await pool.query("SELECT user_id, via, token_name, action, detail FROM app.agent_action WHERE page_id = $1", [made.databaseId])).rows).toEqual([{ user_id: w.ben, via: "mcp", token_name: "Claude Code", action: "create_database", detail: { rows: 2, columns: 2 } }]);
    await client.close();
  });

  it("negative: a table it can't read, a page that isn't there and a reader make nothing", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write"));
    const refusal = async (args: Record<string, unknown>) => { const r = await call(client, "create_database", { title: "T", csv: CSV, ...args }); return [r.isError, text(r)]; };
    expect(await refusal({ csv: 'Name,City\nAda,"Oslo' })).toEqual([true, expect.stringContaining("row 1 after the column names is never closed")]);
    expect(await refusal({ parentId: "p_nothing" })).toEqual([true, "that page doesn't exist or can't be changed"]);
    const reader = await connect(await w.tokenFor(w.ben, "read"));
    await expect(call(reader, "create_database", { title: "T", csv: CSV })).rejects.toThrow("Tool create_database not found");
    expect(await rowsIn(w.ws)).toBe(0);
    await client.close();
    await reader.close();
  });

  it("edge case: the longest table fits a request, and one more character is told so", async () => {
    const w = await world();
    const client = await connect(await w.tokenFor(w.ben, "write"));
    // Characters of three bytes each: the most a table can weigh.
    const csv = `Name,Note\n${Array.from({ length: 10 }, (_, i) => `N${i},${"\u6771".repeat(9_900)}`).join("\n")}`;
    const full = csv + " ".repeat(100_000 - csv.length);
    const { databaseId } = data<{ databaseId: string }>(await call(client, "create_database", { title: "Long", csv: full }));
    expect(data<{ rows: unknown[] }>(await call(client, "get_rows", { databaseId })).rows).toHaveLength(10);
    expect(data<{ total: number }>(await call(client, "get_rows", { databaseId, where: [{ property: "title", operator: "=", value: "N3" }] })).total).toBe(1);
    expect(data<{ all: object }>(await call(client, "summarize_rows", { databaseId, where: [{ property: "Note", operator: "empty" }] })).all).toEqual({ rows: 0 });
    const over = await call(client, "create_database", { title: "Long", csv: `${full} ` }).then((r) => ({ error: r.isError, said: text(r) }), (e: Error) => ({ error: true, said: e.message }));
    expect(over.error).toBe(true);
    expect(await rowsIn(w.ws)).toBe(11);
    await client.close();
  });
});
