import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { DEV_AUTH_SECRET } from "../config.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { slackApi } from "./api.ts";
import { connectState, openToken } from "./install.ts";
import { SLACK_CALLBACK } from "./routes.ts";

/**
 * Connecting a workspace to Slack through the API (M5 PR 5; decision 0069), with real sessions and a stand-in for
 * Slack's side: who may, what comes back from Slack and who is believed, and what the app is told.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "https://app.test";
const mail = memoryTransport();
const key = randomBytes(32);
const asked: Array<{ method: string; body: string; authorization: string }> = [];
/** What Slack answers to the code `good`. */
let team = { id: "T1", name: "Acme" };
let down = false;
const fetcher = (async (url: string, init: RequestInit) => {
  if (down) throw new TypeError("fetch failed");
  const method = url.replace("https://slack.com/api/", "");
  asked.push({ method, body: String(init.body), authorization: new Headers(init.headers).get("authorization")! });
  if (method === "auth.revoke") return Response.json({ ok: true, revoked: true });
  if (new URLSearchParams(String(init.body)).get("code") !== "good") return Response.json({ ok: false, error: "invalid_code" });
  return Response.json({ ok: true, access_token: `xoxb-${team.id}`, token_type: "bot", team });
}) as unknown as typeof fetch;

let app: FastifyInstance;
let off: FastifyInstance;
beforeAll(async () => {
  const common = { pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail };
  app = buildApp({ ...common, slack: { api: slackApi({ clientId: "1.2", clientSecret: "secret12", fetcher }), key } });
  off = buildApp(common);
});
afterAll(async () => {
  await app.close();
  await off.close();
  await db.drop();
});

type Call = (method: "GET" | "POST" | "DELETE", url: string, payload?: object, over?: { at?: FastifyInstance; workspace?: string | null }) => Promise<LightMyRequestResponse>;
let count = 0;
async function signedIn(role: "owner" | "admin" | "member" | "guest", workspace: string): Promise<{ call: Call; id: string; name: string }> {
  const n = ++count;
  const email = `slack${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, { at = app, workspace: named = workspace } = {}) => {
    const headers: Record<string, string> = { "x-real-ip": `10.8.0.${n}`, origin: ORIGIN, ...(named === null ? {} : { "x-workspace-id": named }) };
    if (jar.size > 0) headers["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await at.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  await call("POST", "/api/invites/start", { invite: secret }, { workspace: null });
  await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" }, { workspace: null });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code }, { workspace: null });
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` }, { workspace: null })).statusCode).toBe(200);
  return { call, id: (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id, name: `Person ${n}` };
}
let w = 0;
async function setup(role: "owner" | "admin" = "owner") {
  const ws = `w_s${++w}`;
  await ensureWorkspace(pool, ws, "Studio");
  return { ws, me: await signedIn(role, ws) };
}
/** Slack's yes, as it sends the browser back: the callback with the state from our link. */
async function back(call: Call, answer: Record<string, string> = { code: "good" }, state?: string): Promise<LightMyRequestResponse> {
  const sent = state ?? new URL((await call("POST", "/api/slack/connect", {})).json<{ url: string }>().url).searchParams.get("state")!;
  // The browser comes from Slack: no header of ours with it.
  return call("GET", `${SLACK_CALLBACK}?${new URLSearchParams({ state: sent, ...answer })}`, undefined, { workspace: null });
}
const stored = async (ws: string) => (await pool.query<{ token: Buffer; connected_by: string }>("SELECT token, connected_by FROM app.slack_install WHERE workspace_id = $1", [ws])).rows[0];
beforeEach(async () => {
  // A token is only handed back once no workspace has its team.
  await pool.query("DELETE FROM app.slack_install");
  asked.length = 0;
  team = { id: "T1", name: "Acme" };
  down = false;
});

describe("positive", () => {
  it.each(["owner", "admin"] as const)("lets an %s connect: to Slack, back with a code, and to the members screen with the token kept", async (role) => {
    const { ws, me } = await setup(role);
    expect((await me.call("GET", "/api/slack")).json()).toEqual({ available: true, connection: null });
    const res = await back(me.call);
    expect([res.statusCode, res.headers["location"]]).toEqual([303, `${ORIGIN}/members?w=${ws}&slack=connected`]);
    expect(res.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
    expect(new URLSearchParams(asked[0]!.body).get("redirect_uri")).toBe(`${ORIGIN}/api/slack/callback`);
    const row = await stored(ws);
    expect([openToken(key, ws, row!.token), row!.connected_by]).toEqual(["xoxb-T1", me.id]);
    const seen = await me.call("GET", "/api/slack");
    expect(seen.json()).toMatchObject({ available: true, connection: { team: "Acme", connectedBy: me.name, broken: false } });
    expect(seen.body).not.toContain("xoxb");
    expect(seen.headers["cache-control"]).toBe("no-store");
  });

  it("disconnects: the token is deleted and handed back", async () => {
    const { ws, me } = await setup();
    await back(me.call);
    expect((await me.call("DELETE", "/api/slack")).statusCode).toBe(204);
    expect(await stored(ws)).toBeUndefined();
    expect(asked.at(-1)).toMatchObject({ method: "auth.revoke", authorization: "Bearer xoxb-T1" });
    expect((await me.call("GET", "/api/slack")).json()).toEqual({ available: true, connection: null });
  });

  it("says when someone turned it down in Slack", async () => {
    const { ws, me } = await setup();
    expect((await back(me.call, { error: "access_denied" })).headers["location"]).toBe(`${ORIGIN}/members?w=${ws}&slack=declined`);
    expect(await stored(ws)).toBeUndefined();
  });
});

describe("negative", () => {
  it("refuses members, guests, people elsewhere and nobody signed in, on every route", async () => {
    const { ws, me } = await setup();
    await back(me.call);
    const elsewhere = await setup();
    for (const [who, status] of [[await signedIn("member", ws), 403], [await signedIn("guest", ws), 403], [elsewhere.me, 404]] as const) {
      for (const [method, url, body] of [["GET", "/api/slack"], ["POST", "/api/slack/connect", {}], ["DELETE", "/api/slack"]] as const) expect((await who.call(method, url, body, { workspace: ws })).statusCode, `${method} ${url}`).toBe(status);
    }
    expect((await app.inject({ method: "DELETE", url: "/api/slack", headers: { "x-workspace-id": ws } })).statusCode).toBe(401);
    expect(await stored(ws)).toBeDefined();
  });

  it("believes Slack's answer only from the person who asked: another owner, or nobody, changes nothing", async () => {
    const { ws, me } = await setup();
    const other = await signedIn("owner", ws);
    const state = connectState(DEV_AUTH_SECRET, { userId: me.id, workspaceId: ws });
    const refused = [303, `${ORIGIN}/members?slack=failed`];
    const theirs = await back(other.call, { code: "good" }, state);
    expect([theirs.statusCode, theirs.headers["location"]]).toEqual(refused);
    const nobody = await app.inject({ method: "GET", url: `${SLACK_CALLBACK}?${new URLSearchParams({ state, code: "good" })}` });
    expect([nobody.statusCode, nobody.headers["location"]]).toEqual(refused);
    for (const bad of ["x", connectState("another secret", { userId: me.id, workspaceId: ws }), connectState(DEV_AUTH_SECRET, { userId: me.id, workspaceId: ws }, Date.now() - 11 * 60_000)]) {
      expect((await back(me.call, { code: "good" }, bad)).headers["location"]).toBe(refused[1]);
    }
    expect(await stored(ws)).toBeUndefined();
    // Nothing was asked of Slack, so the code is still good for whoever it belongs to.
    expect(asked).toEqual([]);
  });

  it("refuses someone who stopped being an admin while they were in Slack", async () => {
    const { ws, me } = await setup("admin");
    const state = connectState(DEV_AUTH_SECRET, { userId: me.id, workspaceId: ws });
    await pool.query("UPDATE app.workspace_member SET role = 'member' WHERE user_id = $1", [me.id]);
    expect((await back(me.call, { code: "good" }, state)).headers["location"]).toBe(`${ORIGIN}/members?slack=failed`);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [me.id]);
    expect((await back(me.call, { code: "good" }, state)).headers["location"]).toBe(`${ORIGIN}/members?slack=failed`);
    expect([await stored(ws), asked]).toEqual([undefined, []]);
  });

  it("says it failed when Slack refuses the code, answers something else, or can't be reached", async () => {
    const { ws, me } = await setup();
    const failed = `${ORIGIN}/members?w=${ws}&slack=failed`;
    expect((await back(me.call, { code: "bad" })).headers["location"]).toBe(failed);
    expect((await back(me.call, { error: "server_error" })).headers["location"]).toBe(failed);
    expect((await back(me.call, {})).headers["location"]).toBe(failed);
    down = true;
    expect((await back(me.call)).headers["location"]).toBe(failed);
    expect(await stored(ws)).toBeUndefined();
  });

  it("offers nothing on a server with no Slack app", async () => {
    const { me } = await setup();
    expect((await me.call("GET", "/api/slack", undefined, { at: off })).json()).toEqual({ available: false, connection: null });
    for (const [method, url, body] of [["POST", "/api/slack/connect", {}], ["DELETE", "/api/slack"], ["GET", `${SLACK_CALLBACK}?state=x`]] as const) expect((await me.call(method, url, body, { at: off })).statusCode, url).toBe(503);
  });

  it("refuses a callback with no state, and anything but an empty body to connect", async () => {
    const { me } = await setup();
    expect((await me.call("GET", `${SLACK_CALLBACK}?code=good`)).statusCode).toBe(400);
    expect((await me.call("POST", "/api/slack/connect", { team: "T9" })).statusCode).toBe(400);
  });
});

describe("edge cases", () => {
  it("replaces one Slack team by another, handing the first one's token back", async () => {
    const { ws, me } = await setup();
    await back(me.call);
    team = { id: "T2", name: "Beta" };
    await back(me.call);
    expect(openToken(key, ws, (await stored(ws))!.token)).toBe("xoxb-T2");
    expect(asked.at(-1)).toMatchObject({ method: "auth.revoke", authorization: "Bearer xoxb-T1" });
  });

  it("is fine with disconnecting twice", async () => {
    const { me } = await setup();
    expect((await me.call("DELETE", "/api/slack")).statusCode).toBe(204);
    expect(asked).toEqual([]);
  });

  it("ignores parameters Slack adds", async () => {
    const { ws, me } = await setup();
    expect((await back(me.call, { code: "good", extra: "1" })).headers["location"]).toBe(`${ORIGIN}/members?w=${ws}&slack=connected`);
  });

  it("answers 500, not a redirect, when the database fails on the way", async () => {
    const { ws, me } = await setup();
    const state = connectState(DEV_AUTH_SECRET, { userId: me.id, workspaceId: ws });
    const broken = buildApp({ pool: { query: () => Promise.reject(new Error("away")), connect: () => Promise.reject(new Error("away")) } as unknown as typeof pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, slack: { api: slackApi({ clientId: "1.2", clientSecret: "secret12", fetcher }), key } });
    expect((await me.call("GET", `${SLACK_CALLBACK}?${new URLSearchParams({ state, code: "good" })}`, undefined, { at: broken })).statusCode).toBe(500);
    await broken.close();
  });
});
