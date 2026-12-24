import { AiError, costOf, managedCharge, MAX_SELECTION, scriptedProvider, type Mode, type Provider, type StreamRequest } from "@workspace/ai";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AI_OFF, buildApp } from "../app.ts";
import { createInvite } from "../invites.ts";
import { LinkLimiter } from "../links.ts";
import { ensureWorkspaceOn } from "../plans/testing.ts";
import { memoryTransport } from "../mail.ts";
import { CHECKS_PER_MINUTE } from "./route.ts";
import { openKey } from "./settings.ts";

/**
 * AI's routes (M6 PR 1, decisions 0077-0079): who may use and manage AI, the streamed inline answer and how it is
 * metered, own keys and endpoints, Private pages, and failures. A scripted provider stands in for every real one.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const WS = "w_ai";
const OTHER = "w_ai_other";
const KEY_KEY = randomBytes(32);
const config = { ...AI_OFF, managedKey: "sk-managed-test-0000000000", keyKey: KEY_KEY };

type Made = { mode: Mode; key: string | null; endpointUrl: string | null };
const made: Made[] = [];
const asked: StreamRequest[] = [];
let script: (request: StreamRequest) => ReturnType<Parameters<typeof scriptedProvider>[0]> = () => [
  { text: "Bet" },
  { text: "ter." },
  { stop: "end", usage: [{ model: "claude-opus-5-5", input: 300, output: 50, cacheRead: 0, cacheWrite: 0 }] },
];
let models: string[] = ["claude-opus-5-5", "claude-haiku-5-5", "something-else"];
let listFails: AiError | null = null;
/** How many times a provider was asked for its models: once per key check that reaches it. */
let listed = 0;
/** When set, a request waits at the provider: `reached` says it got there, and it goes on once `until` settles. */
let hold: { reached: () => void; until: Promise<void> } | null = null; let holdList: { reached: () => void; until: Promise<void> } | null = null;
const providerFor = (mode: Mode, key: string | null, endpointUrl: string | null): Provider => {
  made.push({ mode, key, endpointUrl });
  const inner = scriptedProvider((r) => {
    asked.push(r);
    return script(r);
  }, models);
  return {
    stream: (r) =>
      (async function* () {
        const held = hold;
        if (held !== null) {
          held.reached();
          await held.until;
        }
        yield* inner.stream(r);
      })(),
    listModels: async (signal) => {
      listed++; const held = holdList; held?.reached(); await held?.until;
      if (listFails) throw listFails;
      return inner.listModels(signal);
    },
  };
};
let clock = new Date("2026-12-14T12:00:00Z");
let app: FastifyInstance;

type Person = { id: string; call: (method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown, workspace?: string) => Promise<LightMyRequestResponse>; cookie: () => string };
let count = 0;
async function signedIn(role: "owner" | "admin" | "member" | "guest", workspace = WS): Promise<Person> {
  const n = ++count;
  const email = `ai${n}@example.test`;
  const jar = new Map<string, string>();
  const raw = async (method: string, url: string, payload: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { "x-real-ip": `10.8.0.${n}`, origin: ORIGIN, ...headers };
    if (jar.size > 0) h["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await app.inject({ method: method as "GET", url, headers: h, ...(payload === undefined ? {} : { payload: payload as object }) });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  await raw("POST", "/api/invites/start", { invite: secret });
  await raw("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await raw("POST", "/api/auth/sign-in/email-otp", { email, otp: code });
  expect((await raw("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return {
    id,
    call: (method, url, body, ws = workspace) => raw(method, url, body, { "x-workspace-id": ws }),
    cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
  };
}

let owner: Person;
let member: Person;
let guest: Person;
let viewer: Person;
const inline = (over: Record<string, unknown> = {}) => ({ pageId: "doc", action: "improve", selection: "Teh fox.", title: "Doc", before: "", after: "", ...over });
const lines = (res: LightMyRequestResponse) =>
  res.body
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const lastUsage = async () =>
  (await pool.query("SELECT state, mode, model, feature, reserved_micros::int AS reserved, charged_micros::int AS charged, cost_micros::int AS cost FROM app.ai_usage WHERE workspace_id = $1 ORDER BY id DESC LIMIT 1", [WS])).rows[0];

beforeAll(async () => {
  // This file checks keys more often than a person would; the limit itself is tested on an app of its own.
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, ai: { config, providerFor, now: () => clock, checkLimiter: new LinkLimiter({ max: 1_000 }) } });
  await ensureWorkspaceOn(pool, WS, "Acme");
  await ensureWorkspaceOn(pool, OTHER, "Other");
  owner = await signedIn("owner");
  member = await signedIn("member");
  guest = await signedIn("guest");
  viewer = await signedIn("member");
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('doc', $1, 'a', 'Doc'), ('elsewhere', $2, 'a', 'Elsewhere')", [WS, OTHER]);
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, scope, owner_id) VALUES ('mine', $1, 'b', 'Mine', 'private', $2)", [WS, member.id]);
  await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('doc', $1, 'edit')", [guest.id]);
  await pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key, kind) VALUES ($1 || ':doc', $1, 'doc', $2, 'edit', 'Doc', 'a', 'page')", [guest.id, WS]);
  // A member who can only view: their role is member, but the test makes the workspace's pages view-only for them
  // by making them a guest with a view share instead.
  await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = $1", [viewer.id]);
  await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('doc', $1, 'view')", [viewer.id]);
}, 120_000);
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(async () => {
  await pool.query("DELETE FROM app.ai_usage");
  await pool.query("DELETE FROM app.ai_month_total");
  await pool.query("DELETE FROM app.ai_setting");
  await pool.query("DELETE FROM app.ai_person_setting");
  made.length = 0;
  asked.length = 0;
  listFails = null;
  models = ["claude-opus-5-5", "claude-haiku-5-5", "something-else"];
  clock = new Date(clock.getTime() + 61_000);
  script = () => [{ text: "Bet" }, { text: "ter." }, { stop: "end", usage: [{ model: "claude-opus-5-5", input: 300, output: 50, cacheRead: 0, cacheWrite: 0 }] }];
});

describe("positive", () => {
  it("tells a member AI is on and where requests go", async () => {
    const res = await member.call("GET", "/api/ai");
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ available: true, reason: null, where: "Answers by Claude, through Acme's managed AI", privateAsked: false, privateAllowed: false, mcpEnabled: false });
    // Whether MCP is on, so members see the Tokens screen (M6 PR 3a).
    await pool.query("INSERT INTO app.ai_setting (workspace_id, mcp_enabled) VALUES ($1, true)", [WS]);
    expect((await member.call("GET", "/api/ai")).json().mcpEnabled).toBe(true);
  });

  it("streams an inline answer line by line, then settles it at its cost plus 10%", async () => {
    const res = await member.call("POST", "/api/ai/inline", inline());
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("application/x-ndjson; charset=utf-8");
    expect(res.headers["content-encoding"]).toBe("identity");
    expect(res.headers["x-accel-buffering"]).toBe("no");
    expect(lines(res)).toEqual([
      { type: "text", text: "Bet" },
      { type: "text", text: "ter." },
      { type: "done", stop: "end" },
    ]);
    const cost = costOf([{ model: "claude-opus-5-5", input: 300, output: 50, cacheRead: 0, cacheWrite: 0 }])!;
    expect(await lastUsage()).toMatchObject({ state: "settled", mode: "managed", model: "claude-opus-5-5", feature: "inline", charged: managedCharge(cost), cost });
    expect(asked[0]).toMatchObject({ model: "claude-opus-5-5", maxTokens: 4000, effort: "low" });
    expect((asked[0]!.turns[0] as { text: string }).text).toContain("<selection>Teh fox.</selection>");
    expect(made).toEqual([{ mode: "managed", key: null, endpointUrl: null }]);
  });

  it("lets an owner see and change settings, and choose a cheaper model", async () => {
    const before = await owner.call("GET", "/api/ai/settings");
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ aiEnabled: true, mcpEnabled: false, mode: "managed", model: "claude-opus-5-5", serverCapMicros: 10_000_000, managedAvailable: true, ownKeysAvailable: true, keyHint: null });
    const after = await owner.call("PUT", "/api/ai/settings", { model: "claude-haiku-5-5", mcpEnabled: true, monthlyCapMicros: 2_000_000, personCapMicros: 500_000 });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toMatchObject({ model: "claude-haiku-5-5", mcpEnabled: true, monthlyCapMicros: 2_000_000, personCapMicros: 500_000 });
    await member.call("POST", "/api/ai/inline", inline());
    expect(asked.at(-1)!.model).toBe("claude-haiku-5-5");
  });

  it("checks and saves a workspace's own Anthropic key, sealed, shown by its last four characters", async () => {
    const check = await owner.call("POST", "/api/ai/check", { mode: "anthropic-key", key: "sk-ant-own-1234" });
    expect(check.json()).toEqual({ models: ["claude-opus-5-5", "claude-haiku-5-5"] });
    const saved = await owner.call("POST", "/api/ai/key", { mode: "anthropic-key", key: "sk-ant-own-1234", model: "claude-haiku-5-5" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ mode: "anthropic-key", model: "claude-haiku-5-5", keyHint: "1234" });
    expect(JSON.stringify(saved.json())).not.toContain("sk-ant-own");
    const row = (await pool.query<{ sealed_key: Buffer }>("SELECT sealed_key FROM app.ai_setting WHERE workspace_id = $1", [WS])).rows[0]!;
    expect(row.sealed_key.toString("utf8")).not.toContain("sk-ant-own");
    expect(openKey(KEY_KEY, WS, row.sealed_key)).toBe("sk-ant-own-1234");
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ where: "Answers by Claude, through your workspace's own Anthropic key", privateAsked: true });
    made.length = 0;
    await member.call("POST", "/api/ai/inline", inline());
    expect(made).toEqual([{ mode: "anthropic-key", key: "sk-ant-own-1234", endpointUrl: null }]);
    expect(await lastUsage()).toMatchObject({ mode: "anthropic-key", state: "settled", charged: costOf([{ model: "claude-opus-5-5", input: 300, output: 50, cacheRead: 0, cacheWrite: 0 }]) });
    // Back to managed forgets the key.
    expect((await owner.call("DELETE", "/api/ai/key")).json()).toMatchObject({ mode: "managed", keyHint: null, model: "claude-opus-5-5" });
    expect((await pool.query("SELECT sealed_key FROM app.ai_setting WHERE workspace_id = $1", [WS])).rows[0].sealed_key).toBeNull();
  });

  it("saves an endpoint without a key and names its host to members", async () => {
    models = ["llama3", "qwen"];
    const saved = await owner.call("POST", "/api/ai/key", { mode: "endpoint", endpointUrl: "https://llm.example.com/v1", model: "qwen" });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ mode: "endpoint", endpointUrl: "https://llm.example.com/v1", keyHint: null, model: "qwen" });
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ where: "Answers by a model your admins chose, at llm.example.com" });
  });

  it("shows the month's usage and a CSV to owners", async () => {
    await member.call("POST", "/api/ai/inline", inline());
    const usage = await owner.call("GET", "/api/ai/usage");
    expect(usage.json()).toMatchObject({ requests: 1, byFeature: [{ feature: "inline", requests: 1 }] });
    const csv = await owner.call("GET", `/api/ai/usage.csv?month=${clock.toISOString().slice(0, 7)}`);
    expect(csv.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(csv.headers["content-disposition"]).toMatch(/^attachment; filename="ai-usage-\d{4}-\d{2}\.csv"$/);
    expect(csv.body.split("\n")).toHaveLength(3);
  });

  it("a member can allow their Private pages with the workspace's own key, and then use AI there", async () => {
    await owner.call("POST", "/api/ai/key", { mode: "anthropic-key", key: "sk-ant-own-1234", model: "claude-opus-5-5" });
    expect((await member.call("POST", "/api/ai/inline", inline({ pageId: "mine" }))).json()).toMatchObject({ code: "private" });
    expect((await member.call("PUT", "/api/ai/me", { privateAllowed: true })).statusCode).toBe(204);
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ privateAllowed: true });
    expect((await member.call("POST", "/api/ai/inline", inline({ pageId: "mine" }))).statusCode).toBe(200);
  });
});

  it("an admin manages AI as an owner does", async () => {
    const admin = await signedIn("admin");
    expect((await admin.call("PUT", "/api/ai/settings", { personCapMicros: 2_000_000 })).statusCode).toBe(200);
    expect((await admin.call("GET", "/api/ai/settings")).json()).toMatchObject({ personCapMicros: 2_000_000 });
    expect((await admin.call("GET", "/api/ai/usage")).statusCode).toBe(200);
  });

  it("passes a fallback's restart on, so the declined model's words are dropped", async () => {
    script = () => [{ text: "Half of" }, { restart: true }, { text: "Better." }, { stop: "end", usage: [{ model: "claude-opus-5-5", input: 300, output: 20, cacheRead: 0, cacheWrite: 0 }, { model: "claude-opus-4-8", input: 320, output: 30, cacheRead: 0, cacheWrite: 0 }] }];
    const res = await member.call("POST", "/api/ai/inline", inline());
    expect(lines(res)).toEqual([{ type: "text", text: "Half of" }, { type: "restart" }, { type: "text", text: "Better." }, { type: "done", stop: "end" }]);
    // Both models that ran are paid for, and the reservation held enough for both.
    const row = await lastUsage();
    expect(row.charged).toBe(managedCharge(costOf([{ model: "claude-opus-5-5", input: 300, output: 20, cacheRead: 0, cacheWrite: 0 }, { model: "claude-opus-4-8", input: 320, output: 30, cacheRead: 0, cacheWrite: 0 }])!));
    expect(row.charged).toBeLessThanOrEqual(row.reserved);
  });

describe("negative", () => {
  it("guests have no AI", async () => {
    // A guest isn't told MCP is on: they can't have tokens.
    await pool.query("INSERT INTO app.ai_setting (workspace_id, mcp_enabled) VALUES ($1, true)", [WS]);
    expect((await guest.call("GET", "/api/ai")).json()).toEqual({ available: false, reason: "guest", where: null, privateAsked: false, privateAllowed: false, mcpEnabled: false });
    const res = await guest.call("POST", "/api/ai/inline", inline());
    expect([res.statusCode, res.json().code]).toEqual([403, "guest"]);
    expect((await guest.call("PUT", "/api/ai/me", { privateAllowed: true })).statusCode).toBe(403);
    expect(await lastUsage()).toBeUndefined();
  });

  it("members can't manage AI", async () => {
    for (const [method, url, body] of [
      ["GET", "/api/ai/settings", undefined],
      ["PUT", "/api/ai/settings", { aiEnabled: false }],
      ["POST", "/api/ai/check", { mode: "anthropic-key", key: "k" }],
      ["POST", "/api/ai/key", { mode: "anthropic-key", key: "k", model: "claude-opus-5-5" }],
      ["DELETE", "/api/ai/key", undefined],
      ["GET", "/api/ai/usage", undefined],
      ["GET", "/api/ai/usage.csv", undefined],
    ] as const) {
      expect((await member.call(method, url, body)).statusCode, `${method} ${url}`).toBe(403);
    }
    expect(made).toEqual([]);
  });

  it("with AI off, nothing is sent and members are told", async () => {
    await owner.call("PUT", "/api/ai/settings", { aiEnabled: false });
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ available: false, reason: "off", where: null });
    const res = await member.call("POST", "/api/ai/inline", inline());
    expect([res.statusCode, res.json().code]).toEqual([403, "off"]);
    expect(asked).toEqual([]);
  });

  it("another member's Private page is not found, as a page that doesn't exist", async () => {
    const res = await owner.call("POST", "/api/ai/inline", inline({ pageId: "mine" }));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual((await owner.call("POST", "/api/ai/inline", inline({ pageId: "missing" }))).json());
    expect(asked).toEqual([]);
  });

  it("a page someone can only view, one in another workspace and one that doesn't exist", async () => {
    // The viewer is a guest with a view share here, so it is refused as a guest; the page checks use the member.
    expect((await viewer.call("POST", "/api/ai/inline", inline())).statusCode).toBe(403);
    const elsewhere = await member.call("POST", "/api/ai/inline", inline({ pageId: "elsewhere" }));
    const missing = await member.call("POST", "/api/ai/inline", inline({ pageId: "missing" }));
    expect([elsewhere.statusCode, missing.statusCode]).toEqual([404, 404]);
    expect(elsewhere.json()).toEqual(missing.json());
    expect(asked).toEqual([]);
  });

  it("refuses bad input before reserving anything", async () => {
    expect((await member.call("POST", "/api/ai/inline", inline({ selection: "x".repeat(MAX_SELECTION + 1) }))).json()).toMatchObject({ code: "input" });
    expect((await member.call("POST", "/api/ai/inline", inline({ selection: " " }))).json()).toMatchObject({ code: "input" });
    expect((await member.call("POST", "/api/ai/inline", inline({ action: "translate" }))).json()).toMatchObject({ code: "input" });
    expect((await member.call("POST", "/api/ai/inline", inline({ action: "delete" }))).statusCode).toBe(400);
    expect((await member.call("POST", "/api/ai/inline", { ...inline(), extra: 1 })).statusCode).toBe(400);
    expect(await lastUsage()).toBeUndefined();
  });

  it("refuses at the workspace's cap, before the provider is asked", async () => {
    await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 1 });
    const res = await member.call("POST", "/api/ai/inline", inline());
    expect([res.statusCode, res.json().code]).toEqual([429, "cap"]);
    expect(asked).toEqual([]);
  });

  it("a key the provider refuses isn't saved; an endpoint at a private address isn't either", async () => {
    listFails = new AiError("key", "no");
    expect((await owner.call("POST", "/api/ai/key", { mode: "anthropic-key", key: "sk-bad", model: "claude-opus-5-5" })).json()).toMatchObject({ code: "input", error: "the provider refused that key" });
    // An endpoint that wants a key, asked without one, isn't said to have refused a key it wasn't given.
    expect((await owner.call("POST", "/api/ai/check", { mode: "endpoint", endpointUrl: "https://llm.example.com/v1" })).json()).toMatchObject({ code: "input", error: "the service asks for a key" });
    expect((await owner.call("POST", "/api/ai/check", { mode: "endpoint", endpointUrl: "https://llm.example.com/v1", key: "wrong" })).json()).toMatchObject({ error: "the provider refused that key" });
    listFails = null;
    const priv = await owner.call("POST", "/api/ai/check", { mode: "endpoint", endpointUrl: "https://169.254.169.254/v1" });
    expect(priv.json()).toMatchObject({ code: "input", error: "the service must be on a public address" });
    expect((await owner.call("POST", "/api/ai/check", { mode: "openai-key" })).json()).toMatchObject({ error: "enter the key" });
    expect((await owner.call("POST", "/api/ai/check", { mode: "endpoint" })).json()).toMatchObject({ error: "enter the service's address" });
    expect((await owner.call("POST", "/api/ai/key", { mode: "anthropic-key", key: "sk-x", model: "something-else" })).json()).toMatchObject({ error: "choose one of the models the check found" });
    expect((await pool.query("SELECT count(*)::int AS n FROM app.ai_setting")).rows[0].n).toBe(0);
  });

  it("refuses a model managed AI doesn't offer, unknown fields and an empty change", async () => {
    expect((await owner.call("PUT", "/api/ai/settings", { model: "gpt-x" })).json()).toMatchObject({ code: "input" });
    expect((await owner.call("PUT", "/api/ai/settings", { mode: "endpoint" })).statusCode).toBe(400);
    expect((await owner.call("PUT", "/api/ai/settings", {})).statusCode).toBe(400);
    expect((await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: -1 })).statusCode).toBe(400);
    expect((await owner.call("GET", "/api/ai/usage?month=2026-13")).statusCode).toBe(400);
  });

  it("refuses key checks past the workspace's limit a minute, whoever asks, before any provider is asked", async () => {
    const admin = await signedIn("admin");
    const limited = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, ai: { config, providerFor, checkLimiter: new LinkLimiter({ max: 2 }) } });
    const ask = (who: Person, url: string, payload: object) =>
      limited.inject({ method: "POST", url, headers: { origin: ORIGIN, cookie: who.cookie(), "x-workspace-id": WS, "x-real-ip": "10.9.0.1" }, payload });
    try {
      const before = listed;
      expect((await ask(owner, "/api/ai/check", { mode: "anthropic-key", key: "sk-ant-own-1" })).statusCode).toBe(200);
      expect((await ask(admin, "/api/ai/check", { mode: "anthropic-key", key: "sk-ant-own-2" })).statusCode).toBe(200);
      const third = await ask(owner, "/api/ai/check", { mode: "anthropic-key", key: "sk-ant-own-3" });
      expect([third.statusCode, third.json().code]).toEqual([429, "rate"]);
      const saving = await ask(admin, "/api/ai/key", { mode: "anthropic-key", key: "sk-ant-own-4", model: "claude-opus-5-5" });
      expect([saving.statusCode, saving.json().code]).toEqual([429, "rate"]);
      expect(listed - before).toBe(2);
      expect((await pool.query("SELECT count(*)::int AS n FROM app.ai_setting WHERE workspace_id = $1 AND key_hint IS NOT NULL", [WS])).rows[0].n).toBe(0);
    } finally {
      await limited.close();
    }
  });

  it("a server without managed AI or a key for own keys says so", async () => {
    const bare = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, ai: { config: AI_OFF, providerFor } });
    try {
      const res = await bare.inject({ method: "POST", url: "/api/ai/inline", headers: { origin: ORIGIN, cookie: member.cookie(), "x-workspace-id": WS }, payload: inline() });
      expect([res.statusCode, res.json().code]).toEqual([503, "not-set-up"]);
      const own = await bare.inject({ method: "POST", url: "/api/ai/check", headers: { origin: ORIGIN, cookie: owner.cookie(), "x-workspace-id": WS }, payload: { mode: "openai-key", key: "sk" } });
      expect([own.statusCode, own.json().code]).toEqual([503, "not-set-up"]);
      // An endpoint that wants a key: the admin is told this server can't keep one, rather than that a key was refused.
      listFails = new AiError("key", "no");
      const endpoint = await bare.inject({ method: "POST", url: "/api/ai/check", headers: { origin: ORIGIN, cookie: owner.cookie(), "x-workspace-id": WS }, payload: { mode: "endpoint", endpointUrl: "https://llm.example.com/v1" } });
      expect(endpoint.json()).toMatchObject({ code: "input", error: "the service asks for a key, and keys can't be saved here: whoever runs this server hasn't set that up" });
    } finally {
      listFails = null;
      await bare.close();
    }
  });
});

describe("edge cases", () => {
  it("counts key checks per workspace: another workspace still checks once one is at its limit", async () => {
    const otherOwner = await signedIn("owner", OTHER);
    const limited = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, ai: { config, providerFor, checkLimiter: new LinkLimiter({ max: 1 }) } });
    const ask = (who: Person, workspace: string) =>
      limited.inject({ method: "POST", url: "/api/ai/check", headers: { origin: ORIGIN, cookie: who.cookie(), "x-workspace-id": workspace, "x-real-ip": "10.9.0.2" }, payload: { mode: "anthropic-key", key: "sk-ant-own-5" } });
    try {
      expect((await ask(owner, WS)).statusCode).toBe(200);
      expect((await ask(owner, WS)).statusCode).toBe(429);
      expect((await ask(otherOwner, OTHER)).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("allows a person setting up plenty of checks a minute by default", () => {
    expect(CHECKS_PER_MINUTE).toBe(20);
  });

  it("an answer that breaks off says so and is charged its reservation", async () => {
    script = () => [{ text: "Hal" }, { error: new AiError("unavailable", "gone") }];
    const res = await member.call("POST", "/api/ai/inline", inline());
    expect(lines(res)).toEqual([
      { type: "text", text: "Hal" },
      { type: "error", code: "unavailable", message: "the answer couldn't be finished: try again" },
    ]);
    const row = await lastUsage();
    expect(row).toMatchObject({ state: "charged" });
    expect(row.charged).toBe(row.reserved);
  });

  it("a request the provider refused before answering costs nothing", async () => {
    script = () => [{ error: new AiError("busy", "slow down", 9) }];
    expect(lines(await member.call("POST", "/api/ai/inline", inline()))).toEqual([{ type: "error", code: "busy", message: "the AI provider is busy: try again in a moment", retryAfterS: 9 }]);
    expect(await lastUsage()).toMatchObject({ state: "settled", charged: 0 });
  });

  it("an answer without usage is charged its reservation; a refusal is settled at what it used", async () => {
    script = () => [{ text: "x" }, { stop: "end", usage: null }];
    await member.call("POST", "/api/ai/inline", inline());
    const row = await lastUsage();
    expect(row.state).toBe("charged");
    expect(row.charged).toBe(row.reserved);
    script = () => [{ stop: "refusal", usage: [{ model: "claude-opus-5-5", input: 100, output: 0, cacheRead: 0, cacheWrite: 0 }] }];
    expect(lines(await member.call("POST", "/api/ai/inline", inline()))).toEqual([{ type: "done", stop: "refusal" }]);
    expect(await lastUsage()).toMatchObject({ state: "settled", charged: managedCharge(costOf([{ model: "claude-opus-5-5", input: 100, output: 0, cacheRead: 0, cacheWrite: 0 }])!) });
  });

  it("an own key the provider stops taking turns AI off until a new key is saved", async () => {
    await owner.call("POST", "/api/ai/key", { mode: "openai-key", key: "sk-openai-9999", model: "something-else" });
    script = () => [{ error: new AiError("key", "revoked") }];
    expect(lines(await member.call("POST", "/api/ai/inline", inline()))).toEqual([{ type: "error", code: "key", message: "the workspace's AI key stopped working: an admin must save a new one" }]);
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ available: false, reason: "key-broken" });
    expect((await owner.call("GET", "/api/ai/settings")).json()).toMatchObject({ keyBroken: true });
    expect((await member.call("POST", "/api/ai/inline", inline())).json()).toMatchObject({ code: "key-broken" });
    // Changing the model alone keeps it broken; saving a key mends it.
    expect((await owner.call("PUT", "/api/ai/settings", { model: "anything-else" })).json()).toMatchObject({ keyBroken: true });
    await owner.call("POST", "/api/ai/key", { mode: "openai-key", key: "sk-openai-0000", model: "something-else" });
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ available: true });
  });

  it("a key sealed under another AI_KEY_KEY can't be read: the status and the request say it's broken", async () => {
    await owner.call("POST", "/api/ai/key", { mode: "anthropic-key", key: "sk-ant-own-1234", model: "claude-opus-5-5" });
    await pool.query("UPDATE app.ai_setting SET sealed_key = $2 WHERE workspace_id = $1", [WS, Buffer.concat([randomBytes(28), Buffer.from("garbage")])]);
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ available: false, reason: "key-broken" });
    const res = await member.call("POST", "/api/ai/inline", inline());
    expect([res.statusCode, res.json().code]).toEqual([403, "key-broken"]);
    expect(await lastUsage()).toBeUndefined();
  });

  it("a person who goes away mid-answer stops the provider and is charged the reservation", async () => {
    let stopped = false;
    script = (r) => {
      r.signal.addEventListener("abort", () => (stopped = true));
      return [{ text: "a" }, { text: "b", delayMs: 5_000 }, { stop: "end", usage: null }];
    };
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as AddressInfo;
      const controller = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/api/ai/inline`, {
        method: "POST",
        headers: { origin: ORIGIN, cookie: member.cookie(), "x-workspace-id": WS, "content-type": "application/json", "x-real-ip": "10.8.0.99" },
        body: JSON.stringify(inline()),
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(first).toBe('{"type":"text","text":"a"}\n');
      controller.abort();
      for (let i = 0; i < 50 && (await lastUsage())?.state === "reserved"; i++) await new Promise((r) => setTimeout(r, 20));
      expect(stopped).toBe(true);
      const row = await lastUsage();
      expect(row.state).toBe("charged");
      expect(row.charged).toBe(row.reserved);
    } finally {
      await app.close();
      app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, ai: { config, providerFor, now: () => clock, checkLimiter: new LinkLimiter({ max: 1_000 }) } });
    }
  });

  it("a workspace made after the migration has AI on with no row, and one row per workspace after a change", async () => {
    expect((await pool.query("SELECT count(*)::int AS n FROM app.ai_setting WHERE workspace_id = $1", [WS])).rows[0].n).toBe(0);
    await owner.call("PUT", "/api/ai/settings", { aiEnabled: false });
    await owner.call("PUT", "/api/ai/settings", { aiEnabled: true });
    expect((await pool.query("SELECT count(*)::int AS n FROM app.ai_setting WHERE workspace_id = $1", [WS])).rows[0].n).toBe(1);
  });

  it("an admin's cap above the server's still stops at the server's", async () => {
    await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 1_000_000_000 });
    await pool.query("INSERT INTO app.ai_usage (workspace_id, user_id, started_at, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at, payer) VALUES ($1, $2, $3, date_trunc('month', $3::timestamptz AT TIME ZONE 'UTC'), 'inline', 'managed', 'claude-opus-5-5', 'settled', 0, 9999000, $3, 'us')", [WS, owner.id, clock]);
    expect((await member.call("POST", "/api/ai/inline", inline())).json()).toMatchObject({ code: "cap" });
  });

  it("what a workspace spent on its own key doesn't use up the server's cap for managed AI, but counts for the admins'", async () => {
    const spend = (mode: string, micros: number) =>
      pool.query("INSERT INTO app.ai_usage (workspace_id, user_id, started_at, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at, payer) VALUES ($1, $2, $3, date_trunc('month', $3::timestamptz AT TIME ZONE 'UTC'), 'inline', $4, 'claude-opus-5-5', 'settled', 0, $5, $3, CASE WHEN $4 = 'managed' THEN 'us' ELSE 'none' END)", [WS, owner.id, clock, mode, micros]);
    await spend("anthropic-key", 50_000_000);
    expect((await member.call("POST", "/api/ai/inline", inline())).statusCode).toBe(200);
    await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 40_000_000 });
    expect((await member.call("POST", "/api/ai/inline", inline())).json()).toMatchObject({ code: "cap" });
  });

  it("saving or forgetting a key waits for another admin's settings change, as settings changes do", async () => {
    for (const change of [() => owner.call("POST", "/api/ai/key", { mode: "openai-key", key: "sk-openai-3333", model: "something-else" }), () => owner.call("DELETE", "/api/ai/key")]) {
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`ai-settings:${WS}`]);
        let finished = false;
        const pending = change().then((res) => {
          finished = true;
          return res;
        });
        await new Promise((r) => setTimeout(r, 300));
        expect(finished).toBe(false);
        await other.query("COMMIT");
        expect((await pending).statusCode).toBe(200);
      } finally {
        other.release();
      }
    }
  });

  it("an old key's failure doesn't mark a key saved meanwhile as broken", async () => {
    await owner.call("POST", "/api/ai/key", { mode: "openai-key", key: "sk-openai-1111", model: "something-else" });
    // The new key is saved while the old key's request is with the provider, however slow the runner: the request
    // waits there until the save is done, then fails as the old key's.
    script = () => [{ error: new AiError("key", "revoked") }];
    let reached!: () => void;
    let release!: () => void;
    const there = new Promise<void>((r) => (reached = r));
    hold = { reached, until: new Promise<void>((r) => (release = r)) };
    const pending = member.call("POST", "/api/ai/inline", inline());
    try {
      await there;
      hold = null;
      expect((await owner.call("POST", "/api/ai/key", { mode: "openai-key", key: "sk-openai-2222", model: "something-else" })).statusCode).toBe(200);
    } finally {
      hold = null;
      release();
    }
    expect(lines(await pending)).toMatchObject([{ type: "error", code: "key" }]);
    expect((await member.call("GET", "/api/ai")).json()).toMatchObject({ available: true, reason: null });
  });

  it("a reply under the workspace's own key from a model without a price is charged what was reserved, not nothing", async () => {
    await owner.call("POST", "/api/ai/key", { mode: "anthropic-key", key: "sk-ant-own-5678", model: "claude-opus-5-5" });
    script = () => [{ text: "ok" }, { stop: "end", usage: [{ model: "claude-opus-5-5-20270101", input: 300, output: 50, cacheRead: 0, cacheWrite: 0 }] }];
    await member.call("POST", "/api/ai/inline", inline());
    const row = await lastUsage();
    expect(row.reserved).toBeGreaterThan(0);
    expect([row.state, row.charged, row.cost]).toEqual(["settled", row.reserved, null]);
  });

  it("a Private page under managed AI is sent for its owner without asking", async () => {
    expect((await member.call("POST", "/api/ai/inline", inline({ pageId: "mine" }))).statusCode).toBe(200);
  });
});

/** The workspace pays through Stripe (M7 PR 3), with the subscription in `status`; `back` restores its comp. */
async function payThroughStripe(status: string | null): Promise<void> {
  if (status === null) {
    await pool.query("UPDATE app.workspace_plan SET source = 'comped', comped_until = now() + interval '1 year', stripe_status = NULL, subscription_id = NULL WHERE workspace_id = $1", [WS]);
    return;
  }
  await pool.query("UPDATE app.workspace_plan SET source = 'stripe', comped_until = NULL, stripe_status = $2, subscription_id = 'sub_paidtest1' WHERE workspace_id = $1", [WS, status]);
}
const spent = (payer: string, micros: number) =>
  pool.query(
    "INSERT INTO app.ai_usage (workspace_id, user_id, started_at, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at, payer) VALUES ($1, $2, $3, date_trunc('month', $3::timestamptz AT TIME ZONE 'UTC'), 'inline', 'managed', 'claude-opus-5-5', 'settled', 0, $4, $3, $5)",
    [WS, owner.id, clock, micros, payer],
  );
const totals = async () => Object.fromEntries((await pool.query<{ pool: string; micros: string }>("SELECT pool, micros::text FROM app.ai_month_total ORDER BY pool")).rows.map((r) => [r.pool, Number(r.micros)]));

describe("positive, paid AI (M7 PR 3)", () => {
  it("bills a paying workspace's managed AI to it, within its admins' limit or the paid default, and says so", async () => {
    await payThroughStripe("active");
    try {
      expect((await owner.call("GET", "/api/ai/settings")).json()).toMatchObject({ billed: true, serverCapMicros: 50_000_000, paidDefaultMicros: 50_000_000, paidMaxMicros: 500_000_000 });
      expect((await member.call("POST", "/api/ai/inline", inline())).statusCode).toBe(200);
      expect((await pool.query("SELECT payer FROM app.ai_usage WHERE workspace_id = $1", [WS])).rows).toEqual([{ payer: "customer" }]);
      // Billed requests aren't ours: only the server-wide total counts them.
      expect(Object.keys(await totals())).toEqual(["all"]);
      expect((await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 120_000_000 })).json()).toMatchObject({ serverCapMicros: 120_000_000 });
    } finally {
      await payThroughStripe(null);
    }
  });

  it("keeps what we pay for on us, counted in both totals", async () => {
    expect((await owner.call("GET", "/api/ai/settings")).json()).toMatchObject({ billed: false, serverCapMicros: config.workspaceCapMicros });
    expect((await member.call("POST", "/api/ai/inline", inline())).statusCode).toBe(200);
    expect((await pool.query("SELECT payer FROM app.ai_usage WHERE workspace_id = $1", [WS])).rows).toEqual([{ payer: "us" }]);
    const t = await totals();
    expect(t["us"]).toBeGreaterThan(0);
    expect(t["us"]).toBe(t["all"]);
  });
});

describe("negative, paid AI", () => {
  it("refuses a paying workspace's limit above the most, and holds it to the paid default when its admins set none", async () => {
    await payThroughStripe("active");
    try {
      const res = await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 500_000_001 });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatch(/at most|most a workspace's AI limit can be is \$500/);
      expect((await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 500_000_000 })).statusCode).toBe(200);
      await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: null });
      // What we paid for earlier in the month doesn't count against what the workspace is billed, nor the other way.
      await spent("us", 9_999_000);
      expect((await member.call("POST", "/api/ai/inline", inline())).statusCode).toBe(200);
      await spent("customer", 49_999_000);
      expect((await member.call("POST", "/api/ai/inline", inline())).json()).toMatchObject({ code: "cap" });
    } finally {
      await payThroughStripe(null);
    }
  });

  it("holds only managed AI to the paid most: a paying workspace on its own key sets any limit", async () => {
    await payThroughStripe("active");
    try {
      expect((await owner.call("POST", "/api/ai/key", { mode: "openai-key", key: "sk-openai-4444", model: "something-else" })).statusCode).toBe(200);
      expect((await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 2_000_000_000 })).json()).toMatchObject({ monthlyCapMicros: 2_000_000_000 });
      // Back to managed, the saved limit is clamped to the most.
      expect((await owner.call("PUT", "/api/ai/settings", { mode: "managed" })).json()).toMatchObject({ mode: "managed", serverCapMicros: 500_000_000 });
    } finally {
      await payThroughStripe(null);
    }
  });

  it("stops what we pay for at the comp budget, but not what a paying workspace is billed", async () => {
    const before = config.compBudgetMicros;
    (config as { compBudgetMicros: number | null }).compBudgetMicros = 1;
    try {
      expect((await member.call("POST", "/api/ai/inline", inline())).json()).toMatchObject({ code: "budget" });
      await payThroughStripe("active");
      expect((await member.call("POST", "/api/ai/inline", inline())).statusCode).toBe(200);
    } finally {
      (config as { compBudgetMicros: number | null }).compBudgetMicros = before;
      await payThroughStripe(null);
    }
  });
});

describe("edge cases, paid AI", () => {
  it("holds a workspace whose payment is failing to the paid default, and a limit saved while comped to the most", async () => {
    await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 900_000_000 });
    await payThroughStripe("active");
    try {
      expect((await owner.call("GET", "/api/ai/settings")).json()).toMatchObject({ monthlyCapMicros: 900_000_000, serverCapMicros: 500_000_000 });
      await payThroughStripe("past_due");
      expect((await owner.call("GET", "/api/ai/settings")).json()).toMatchObject({ billed: true, serverCapMicros: 50_000_000 });
      await spent("customer", 49_999_000);
      expect((await member.call("POST", "/api/ai/inline", inline())).json()).toMatchObject({ code: "cap" });
      // A subscription that ended isn't paying: back on us, within the server's cap.
      await payThroughStripe("canceled");
      expect((await owner.call("GET", "/api/ai/settings")).json()).toMatchObject({ billed: false });
    } finally {
      await payThroughStripe(null);
    }
  });

  it("settles a request we pay for in both totals", async () => {
    expect((await member.call("POST", "/api/ai/inline", inline())).statusCode).toBe(200);
    const charged = Number((await pool.query("SELECT charged_micros::text AS c FROM app.ai_usage WHERE workspace_id = $1", [WS])).rows[0].c);
    expect(await totals()).toEqual({ all: charged, us: charged });
  });
});

/** The service a workspace saved, with a key. */
const LLM = "https://llm.example.com/v1";
const own = (over: Record<string, unknown> = {}) => owner.call("POST", "/api/ai/key", { mode: "endpoint", endpointUrl: LLM, key: "sk-saved-7777", model: "something-else", ...over });
const kept = async () => (await pool.query<{ model: string; endpoint_url: string | null; key_hint: string | null; sealed_key: Buffer | null; key_broken_at: Date | null }>("SELECT model, endpoint_url, key_hint, sealed_key, key_broken_at FROM app.ai_setting WHERE workspace_id = $1", [WS])).rows[0];

describe("positive: another model with the saved key", () => {
  it("lists what the saved service offers and saves one, asking with the saved key and keeping it", async () => {
    await own();
    made.length = 0;
    const res = await owner.call("GET", "/api/ai/models");
    expect([res.json(), res.headers["cache-control"]]).toEqual([{ models }, "no-store"]);
    const saved = await owner.call("PUT", "/api/ai/model", { model: "claude-haiku-5-5" });
    expect(saved.json()).toMatchObject({ mode: "endpoint", model: "claude-haiku-5-5", keyHint: "7777", endpointUrl: LLM });
    expect(saved.body).not.toContain("sk-saved");
    expect(made).toEqual([{ mode: "endpoint", key: "sk-saved-7777", endpointUrl: LLM }, { mode: "endpoint", key: "sk-saved-7777", endpointUrl: LLM }]);
    expect(openKey(KEY_KEY, WS, (await kept())!.sealed_key!)).toBe("sk-saved-7777");
    // The next answer uses it.
    await member.call("POST", "/api/ai/inline", inline());
    expect(asked.at(-1)!.model).toBe("claude-haiku-5-5");
  });

  it("works for an admin, a service without a key, and an Anthropic key, of which only the models we price", async () => {
    await own({ key: undefined });
    const admin = await signedIn("admin");
    expect((await admin.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" })).json()).toMatchObject({ model: "claude-opus-5-5", keyHint: null });
    expect(made.at(-1)).toEqual({ mode: "endpoint", key: null, endpointUrl: LLM });
    await own({ mode: "anthropic-key", endpointUrl: undefined, model: "claude-opus-5-5" });
    expect((await owner.call("GET", "/api/ai/models")).json()).toEqual({ models: ["claude-opus-5-5", "claude-haiku-5-5"] });
    expect((await owner.call("PUT", "/api/ai/model", { model: "something-else" })).statusCode).toBe(400);
  });
});

describe("negative: another model with the saved key", () => {
  it("never sends the saved key to an address in the request", async () => {
    await own();
    made.length = 0;
    await owner.call("GET", `/api/ai/models?endpointUrl=${encodeURIComponent("https://evil.example.com/v1")}`);
    await owner.call("PUT", "/api/ai/model", { model: "claude-opus-5-5", endpointUrl: "https://evil.example.com/v1", mode: "openai-key" });
    // The setup form's check takes an address, and never the saved key with it.
    await owner.call("POST", "/api/ai/check", { mode: "endpoint", endpointUrl: "https://evil.example.com/v1" });
    expect(made.length).toBeGreaterThan(1);
    expect(made.filter((m) => m.key !== null && m.endpointUrl !== LLM)).toEqual([]);
    expect((await kept())!.endpoint_url).toBe(LLM);
  });

  it("is for owners and admins", async () => {
    await own();
    made.length = 0;
    for (const who of [member, guest]) {
      expect((await who.call("GET", "/api/ai/models")).statusCode).toBe(403);
      expect((await who.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" })).statusCode).toBe(403);
    }
    expect((await owner.call("GET", "/api/ai/models", undefined, OTHER)).statusCode).toBeGreaterThanOrEqual(400);
    expect(made).toEqual([]);
    expect((await kept())!.model).toBe("something-else");
  });

  it("refuses a model the service doesn't offer, one that isn't a name, and managed AI, changing nothing", async () => {
    expect((await owner.call("GET", "/api/ai/models")).json()).toMatchObject({ code: "input", error: expect.stringContaining("managed AI") });
    expect((await owner.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" })).statusCode).toBe(400);
    expect(await kept()).toBeUndefined();
    await own();
    expect((await owner.call("PUT", "/api/ai/model", { model: "gone" })).json()).toMatchObject({ code: "input", error: "the service doesn't offer that model now: choose another" });
    for (const body of [{ model: "" }, { model: "a b" }, {}]) expect((await owner.call("PUT", "/api/ai/model", body)).statusCode).toBe(400);
    expect((await kept())!.model).toBe("something-else");
  });

  it("says why the models can't be had: a refused key, a service asking for one, one that is down, an address refused", async () => {
    const why = async () => (await owner.call("GET", "/api/ai/models")).json() as { error: string };
    await own();
    listFails = new AiError("key", "no");
    expect((await why()).error).toBe("the provider refused the saved key: save a new one");
    listFails = new AiError("unavailable", "down");
    expect((await why()).error).toBe("the service didn't answer with its models");
    expect((await owner.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" })).statusCode).toBe(400);
    listFails = null;
    // An address this server no longer calls is refused before the saved key goes with it.
    await pool.query("UPDATE app.ai_setting SET endpoint_url = 'https://169.254.169.254/v1' WHERE workspace_id = $1", [WS]);
    const asked = listed;
    expect((await why()).error).toBe("the service must be on a public address");
    expect(listed).toBe(asked);
    await own({ key: undefined });
    listFails = new AiError("key", "no");
    expect((await why()).error).toBe("the service asks for a key now: save it with one");
    listFails = null;
    await own({ mode: "openai-key", endpointUrl: undefined });
    listFails = new AiError("unavailable", "down");
    expect((await why()).error).toBe("the provider couldn't be reached for its models");
    expect((await kept())!.model).toBe("something-else");
  });
});

describe("edge cases: another model with the saved key", () => {
  it("asks no one when the saved key can't be opened", async () => {
    await own();
    await pool.query("UPDATE app.ai_setting SET sealed_key = $2 WHERE workspace_id = $1", [WS, Buffer.concat([randomBytes(28), Buffer.from("garbage")])]);
    made.length = 0;
    const res = await owner.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" });
    expect([res.statusCode, res.json().code]).toEqual([403, "key-broken"]);
    expect(made).toEqual([]);
  });

  it("clears a key's broken mark once the service has taken the key again", async () => {
    await own();
    await pool.query("UPDATE app.ai_setting SET key_broken_at = now() WHERE workspace_id = $1", [WS]);
    expect((await owner.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" })).json()).toMatchObject({ keyBroken: false });
    expect((await kept())!.key_broken_at).toBeNull();
  });

  it("keeps a key or service saved while the old one was asked, and says so", async () => {
    for (const other of [{ key: "sk-newer-8888" }, { key: undefined }, { endpointUrl: "https://other.example.com/v1" }, { mode: "openai-key", endpointUrl: undefined }]) {
      await own();
      let reached!: () => void;
      let release!: () => void;
      const there = new Promise<void>((r) => (reached = r));
      holdList = { reached, until: new Promise<void>((r) => (release = r)) };
      const pending = owner.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" });
      try {
        await there;
        holdList = null;
        expect((await own(other)).statusCode).toBe(200);
      } finally {
        holdList = null;
        release();
      }
      expect((await pending).statusCode).toBe(409);
      expect(await kept()).toMatchObject({ model: "something-else", key_hint: other.key === undefined && "key" in other ? null : (other.key ?? "sk-saved-7777").slice(-4) });
    }
  });

  it("keeps another service saved meanwhile where neither has a key, or managed AI chosen meanwhile", async () => {
    for (const other of [() => own({ key: undefined, endpointUrl: "https://other.example.com/v1" }), () => owner.call("DELETE", "/api/ai/key")]) {
      await own({ key: undefined });
      let reached!: () => void;
      let release!: () => void;
      const there = new Promise<void>((r) => (reached = r));
      holdList = { reached, until: new Promise<void>((r) => (release = r)) };
      const pending = owner.call("PUT", "/api/ai/model", { model: "claude-haiku-5-5" });
      try {
        await there;
        holdList = null;
        expect((await other()).statusCode).toBe(200);
      } finally {
        holdList = null;
        release();
      }
      expect((await pending).statusCode).toBe(409);
      expect((await kept())!.model).not.toBe("claude-haiku-5-5");
    }
  });

  it("keeps another admin's limit, and AI switched off, saved while the service was asked", async () => {
    await own();
    let reached!: () => void;
    let release!: () => void;
    const there = new Promise<void>((r) => (reached = r));
    holdList = { reached, until: new Promise<void>((r) => (release = r)) };
    const pending = owner.call("PUT", "/api/ai/model", { model: "claude-opus-5-5" });
    try {
      await there;
      expect((await owner.call("PUT", "/api/ai/settings", { monthlyCapMicros: 5_000_000, aiEnabled: false })).statusCode).toBe(200);
    } finally {
      holdList = null;
      release();
    }
    expect((await pending).json()).toMatchObject({ model: "claude-opus-5-5", monthlyCapMicros: 5_000_000, aiEnabled: false });
  });

  it("counts toward the workspace's checks a minute", async () => {
    await own();
    const limited = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, ai: { config, providerFor, checkLimiter: new LinkLimiter({ max: 2 }) } });
    const headers = { origin: ORIGIN, cookie: owner.cookie(), "x-workspace-id": WS, "x-real-ip": "10.9.0.2" };
    const get = () => limited.inject({ method: "GET", url: "/api/ai/models", headers });
    const put = () => limited.inject({ method: "PUT", url: "/api/ai/model", headers, payload: { model: "claude-opus-5-5" } });
    try {
      expect([(await get()).statusCode, (await put()).statusCode, (await get()).statusCode, (await put()).statusCode]).toEqual([200, 200, 429, 429]);
    } finally {
      await limited.close();
    }
  });
});
