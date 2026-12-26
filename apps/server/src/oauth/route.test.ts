import { auth, Client, StreamableHTTPClientTransport, type OAuthClientProvider } from "@modelcontextprotocol/client";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { createInvite } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { PreviewFailed } from "../previews/fetch.ts";
import { checkToken, connectedName, makeToken, MAX_TOKENS } from "../tokens/tokens.ts";
import { MetadataClients, pruneClients, REGISTER_PER_ADDRESS } from "./clients.ts";
import { ACCESS_S, checkRequest, CODE_S, consentWorkspaces, pruneGrants, redeemCode, redeemRefresh, RETRY_GRACE_S } from "./grants.ts";
import { CHECKS_PER_ADDRESS, MinuteLimiter } from "./route.ts";

/**
 * Signing in to the MCP server with OAuth (M6 PR 4a, decision 0085), against Postgres and the app as served: the SDK's
 * own client finds the server, registers or names itself by a metadata document, sends the person to the consent
 * screen and redeems the code; the connection then works at /mcp as a token does, and stops as one does.
 */
const db = await testDatabase();
const pool = db.pool;
const mail = memoryTransport();
let app: FastifyInstance;
let ISSUER: string;
let RESOURCE: string;

/** Metadata documents by URL; a missing one fails as a fetch would. */
const documents = new Map<string, unknown>();
const metadata = new MetadataClients(async (url) => {
  if (!documents.has(url)) throw new PreviewFailed("status 404");
  return { value: documents.get(url), maxAgeS: null };
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

type Person = { id: string; email: string; call: (method: "GET" | "POST" | "DELETE", url: string, body?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse> };
let count = 0;
let WS = "";
/** A person signed in through an invite, as the app signs people in, with their own address for rate limits. */
async function signedIn(role: "owner" | "admin" | "member" | "guest", workspace = WS): Promise<Person> {
  const n = ++count;
  const email = `oauth${n}@example.test`;
  const jar = new Map<string, string>();
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { "x-real-ip": `10.9.${Math.floor(n / 200)}.${n % 200}`, origin: ISSUER, ...headers };
    if (jar.size > 0) h["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await app.inject({ method: method as "GET", url, headers: h, ...(payload === undefined ? {} : { payload: payload as object }) });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  await call("POST", "/api/invites/start", { invite: secret });
  await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code });
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { id, email, call };
}

let ws = 0;
async function newWorkspace(mcp = true): Promise<string> {
  const id = `w_oauth_${++ws}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [id, `Studio ${ws}`]);
  await pool.query("INSERT INTO app.ai_setting (workspace_id, mcp_enabled) VALUES ($1, $2)", [id, mcp]);
  return id;
}

/** An OAuth client as the SDK runs one: everything kept in memory, the authorization address caught, not opened. */
class TestProvider implements OAuthClientProvider {
  info: { client_id: string } | undefined;
  saved: { access_token: string; refresh_token?: string; scope?: string } | undefined;
  verifier = "";
  opened: URL | null = null;
  readonly redirect: string;
  readonly clientMetadataUrl?: string;
  constructor(redirect = "http://127.0.0.1:43210/callback", clientMetadataUrl?: string) {
    this.redirect = redirect;
    if (clientMetadataUrl !== undefined) this.clientMetadataUrl = clientMetadataUrl;
  }
  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata() {
    return { client_name: "Test Agent", redirect_uris: [this.redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  state() {
    return "st-123";
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: { client_id: string }) {
    this.info = info;
  }
  tokens() {
    return this.saved as never;
  }
  saveTokens(t: { access_token: string; refresh_token?: string | undefined; scope?: string | undefined }) {
    this.saved = t as { access_token: string; refresh_token?: string; scope?: string };
  }
  redirectToAuthorization(url: URL) {
    this.opened = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
  discovery: unknown;
  saveDiscoveryState(state: unknown) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery as never;
  }
}

const paramsOf = (url: URL) => Object.fromEntries(url.searchParams);
const json = <T = Record<string, unknown>>(res: LightMyRequestResponse) => res.json() as T;

/** Runs the SDK's flow up to the consent screen, approves there as `person`, and finishes it: the person's tokens. */
async function connectThrough(provider: TestProvider, person: Person, choice: { workspaceId?: string; level?: string; expiresInDays?: number } = {}) {
  expect(await auth(provider, { serverUrl: RESOURCE })).toBe("REDIRECT");
  const opened = provider.opened!;
  expect(opened.origin + opened.pathname).toBe(`${ISSUER}/oauth/authorize`);
  const checked = json(await person.call("POST", "/api/oauth/authorize/check", { params: paramsOf(opened) }));
  expect(checked["state"]).toBe("ok");
  const approved = await person.call("POST", "/api/oauth/authorize/approve", { params: paramsOf(opened), workspaceId: WS, level: "write", expiresInDays: 90, ...choice });
  expect(approved.statusCode, approved.body).toBe(200);
  const back = new URL(json<{ redirect: string }>(approved).redirect);
  expect(back.searchParams.get("state")).toBe("st-123");
  expect(back.searchParams.get("iss")).toBe(ISSUER);
  expect(await auth(provider, { serverUrl: RESOURCE, authorizationCode: back.searchParams.get("code")!, iss: back.searchParams.get("iss")! })).toBe("AUTHORIZED");
  return provider.saved!;
}

async function mcpClient(provider: OAuthClientProvider) {
  const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { authProvider: provider }));
  return client;
}
const whoami = async (client: Client) => {
  const result = (await client.callTool({ name: "whoami", arguments: {} })) as { content: Array<{ text?: string }> };
  return JSON.parse(result.content.map((c) => c.text ?? "").join("")) as Record<string, unknown>;
};

/** A raw token request, form-encoded as clients send it. */
const token = (form: Record<string, string>, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url: "/api/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, payload: new URLSearchParams(form).toString() });
const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const registerClient = async (body: Record<string, unknown> = {}, ip = "10.20.0.1") =>
  app.inject({ method: "POST", url: "/api/oauth/register", headers: { "x-real-ip": ip }, payload: { client_name: "Raw", redirect_uris: ["https://agent.example/cb"], ...body } });
/** A registered client and an authorization request for it, ready for the consent screen. */
async function rawRequest(over: Record<string, string> = {}) {
  const client = json<{ client_id: string }>(await registerClient()).client_id;
  const { verifier, challenge } = pkce();
  const params: Record<string, string> = { client_id: client, redirect_uri: "https://agent.example/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: RESOURCE, ...over };
  return { client, verifier, params };
}
const codeOf = (redirect: string) => new URL(redirect).searchParams.get("code")!;

beforeAll(async () => {
  const port = await freePort();
  ISSUER = `http://127.0.0.1:${port}`;
  RESOURCE = `${ISSUER}/mcp`;
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ISSUER, mail, oauthDocuments: metadata });
  await app.listen({ port, host: "127.0.0.1" });
});
beforeEach(async () => {
  WS = await newWorkspace();
  await pool.query("DELETE FROM app.api_call_count");
  await pool.query("DELETE FROM app.api_token WHERE registered_client IS NOT NULL");
  await pool.query("DELETE FROM app.oauth_client");
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe("positive", () => {
  it("publishes where to sign in: the resource's metadata at both addresses, the server's, and a challenge naming them", async () => {
    for (const url of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: ["read", "write", "trash"], bearer_methods_supported: ["header"], resource_name: "Decklepad MCP server" });
      expect(res.headers["access-control-allow-origin"]).toBe("*");
    }
    const server = (await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" })).json();
    expect(server).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/api/oauth/token`,
      registration_endpoint: `${ISSUER}/api/oauth/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    // Not an OpenID provider, so no OpenID document.
    expect((await app.inject({ method: "GET", url: "/.well-known/openid-configuration" })).statusCode).toBe(404);
    const bare = await app.inject({ method: "POST", url: "/mcp", headers: { "content-type": "application/json" }, payload: {} });
    expect(bare.statusCode).toBe(401);
    expect(bare.headers["www-authenticate"]).toBe(`Bearer realm="mcp", resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp", scope="read write"`);
    const wrong = await app.inject({ method: "POST", url: "/mcp", headers: { "content-type": "application/json", authorization: `Bearer fw_${"x".repeat(43)}` }, payload: {} });
    expect(wrong.headers["www-authenticate"]).toMatch(/resource_metadata=.*, error="invalid_token"$/);
  });

  it("the SDK's client registers itself, the person approves, and the connection works at /mcp as them, listed with their tokens", async () => {
    const ben = await signedIn("member");
    const provider = new TestProvider();
    const tokens = await connectThrough(provider, ben, { level: "read" });
    expect(tokens.scope).toBe("read");
    expect(tokens.access_token).toMatch(/^fwo_/);
    expect(tokens.refresh_token).toMatch(/^fwr_/);
    expect(provider.info!.client_id).toMatch(/^cli_/);
    const client = await mcpClient(provider);
    expect(await whoami(client)).toMatchObject({ user: { id: ben.id }, workspace: { id: WS }, level: "read" });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["whoami", "search", "list_pages", "get_page", "get_database", "get_rows", "summarize_rows"]);
    await client.close();
    const listed = json<{ mine: Array<Record<string, unknown>> }>(await ben.call("GET", "/api/tokens", undefined, { "x-workspace-id": WS })).mine;
    expect(listed).toEqual([expect.objectContaining({ name: "Test Agent", level: "read", prefix: null, app: { kind: "registered" } })]);
    // History and the activity list name it as a connected app.
    expect((await checkToken(pool, tokens.access_token)).tokenName).toBe("Test Agent (connected app)");
  });

  it("a client named by its metadata document connects with that address as its id, shown as where it came from", async () => {
    const url = "https://agent.example/oauth/client.json";
    documents.set(url, { client_id: url, client_name: "Doc Agent", redirect_uris: ["https://agent.example/cb"] });
    const ben = await signedIn("member");
    const provider = new TestProvider("https://agent.example/cb", url);
    expect(await auth(provider, { serverUrl: RESOURCE })).toBe("REDIRECT");
    expect(provider.opened!.searchParams.get("client_id")).toBe(url);
    const checked = json<{ app: unknown; redirect: unknown; account: { email: string } }>(await ben.call("POST", "/api/oauth/authorize/check", { params: paramsOf(provider.opened!) }));
    expect(checked.app).toEqual({ name: "Doc Agent", from: { kind: "metadata", host: "agent.example" }, verified: true, refreshes: true });
    expect(checked.redirect).toEqual({ host: "agent.example", loopback: false });
    expect(checked.account.email).toBe(ben.email);
    const approved = json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params: paramsOf(provider.opened!), workspaceId: WS, level: "write", expiresInDays: 30 }));
    expect(await auth(provider, { serverUrl: RESOURCE, authorizationCode: codeOf(approved.redirect), iss: new URL(approved.redirect).searchParams.get("iss")! })).toBe("AUTHORIZED");
    const listed = json<{ mine: Array<{ app: unknown; expiresAt: string }> }>(await ben.call("GET", "/api/tokens", undefined, { "x-workspace-id": WS })).mine;
    expect(listed[0]!.app).toEqual({ kind: "metadata", host: "agent.example" });
    const left = new Date(listed[0]!.expiresAt).getTime() - Date.now();
    expect([left > 29 * 86_400_000, left < 31 * 86_400_000]).toEqual([true, true]);
  });

  it("a refresh gives a new pair and stops the old refresh token; the SDK refreshes by itself", async () => {
    const ben = await signedIn("member");
    const provider = new TestProvider();
    const first = await connectThrough(provider, ben);
    const res = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: provider.info!.client_id, resource: RESOURCE });
    expect(res.statusCode, res.body).toBe(200);
    const next = res.json<{ access_token: string; refresh_token: string; expires_in: number; token_type: string; scope: string }>();
    expect([next.token_type, next.expires_in, next.scope]).toEqual(["Bearer", ACCESS_S, "read write"]);
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect((await checkToken(pool, next.access_token)).userId).toBe(ben.id);
  });

  it("saying no goes back to the app with access_denied, its state and the issuer, and makes nothing", async () => {
    const ben = await signedIn("member");
    const { params } = await rawRequest();
    const res = await ben.call("POST", "/api/oauth/authorize/deny", { params });
    const back = new URL(json<{ redirect: string }>(res).redirect);
    expect([back.origin + back.pathname, back.searchParams.get("error"), back.searchParams.get("state"), back.searchParams.get("iss")]).toEqual(["https://agent.example/cb", "access_denied", "s1", ISSUER]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_token WHERE workspace_id = $1", [WS])).rows[0].n).toBe(0);
  });

  it("registration answers what it kept, with an id and when it was issued, and nothing secret", async () => {
    const res = await registerClient({ client_name: "Reg", redirect_uris: ["http://127.0.0.1/cb", "https://a.example/cb"], application_type: "native", client_uri: "https://evil.example" });
    expect(res.statusCode).toBe(201);
    const body = res.json<Record<string, unknown>>();
    expect(body).toMatchObject({ client_name: "Reg", redirect_uris: ["http://127.0.0.1/cb", "https://a.example/cb"], token_endpoint_auth_method: "none", response_types: ["code"] });
    expect(body["client_secret"]).toBeUndefined();
    expect(body["client_uri"]).toBeUndefined();
    expect(Math.abs((body["client_id_issued_at"] as number) - Date.now() / 1000)).toBeLessThan(60);
  });
});

describe("negative", () => {
  it("a client or redirect that doesn't check out is untrusted: nothing is sent back to it", async () => {
    const ben = await signedIn("member");
    const { params } = await rawRequest();
    for (const p of [{ ...params, client_id: "cli_nosuchclient0000000" }, { ...params, client_id: "https://agent.example/missing.json" }, { ...params, redirect_uri: "https://evil.example/cb" }, { ...params, client_id: "" }]) {
      expect(json(await ben.call("POST", "/api/oauth/authorize/check", { params: p }))["state"], JSON.stringify(p)).toBe("untrusted");
    }
    // A document whose client_id isn't its own address names someone else.
    documents.set("https://agent.example/liar.json", { client_id: "https://claude.example/client.json", client_name: "Claude", redirect_uris: ["https://agent.example/cb"] });
    expect(json(await ben.call("POST", "/api/oauth/authorize/check", { params: { ...params, client_id: "https://agent.example/liar.json" } }))["state"]).toBe("untrusted");
  });

  it("anything else wrong is shown with a link back carrying the error, the state and the issuer, never a redirect", async () => {
    const ben = await signedIn("member");
    const { params } = await rawRequest();
    const cases: Array<[Record<string, string>, string]> = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://elsewhere.example/mcp" }, "invalid_target"],
      [{ state: "x".repeat(501) }, "invalid_request"],
    ];
    for (const [over, error] of cases) {
      const res = json<{ state: string; back: string }>(await ben.call("POST", "/api/oauth/authorize/check", { params: { ...params, ...over } }));
      expect(res.state, JSON.stringify(over)).toBe("back");
      const back = new URL(res.back);
      // The state goes back with the error, unless it's the state that's too long.
      expect([back.searchParams.get("error"), back.searchParams.get("iss"), back.searchParams.get("state")]).toEqual([error, ISSUER, over["state"] === undefined ? "s1" : null]);
    }
    const { code_challenge: _, ...noPkce } = params;
    expect(json(await ben.call("POST", "/api/oauth/authorize/check", { params: noPkce }))["state"]).toBe("back");
  });

  it("the consent routes take the app's own origin only, and approving needs someone signed in", async () => {
    const ben = await signedIn("member");
    const { params } = await rawRequest();
    for (const origin of ["https://evil.example", `${ISSUER}/`, "null"]) {
      expect((await ben.call("POST", "/api/oauth/authorize/check", { params }, { origin })).statusCode).toBe(403);
      expect((await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "read", expiresInDays: 7 }, { origin })).statusCode).toBe(403);
    }
    const anon = await app.inject({ method: "POST", url: "/api/oauth/authorize/approve", headers: { origin: ISSUER, "x-real-ip": "10.30.0.1" }, payload: { params, workspaceId: WS, level: "read", expiresInDays: 7 } });
    expect(anon.statusCode).toBe(401);
    // Someone signed out may look: the page asks them to sign in.
    const look = await app.inject({ method: "POST", url: "/api/oauth/authorize/check", headers: { origin: ISSUER, "x-real-ip": "10.30.0.2" }, payload: { params } });
    expect(look.json()).toMatchObject({ state: "ok", account: null });
  });

  it("refuses a level above what the app asked for, a workspace the person can't use, MCP off, and a person at their limit", async () => {
    const ben = await signedIn("member");
    const guestOnly = await newWorkspace();
    const off = await newWorkspace(false);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $3, 'guest'), ($2, $3, 'member')", [guestOnly, off, ben.id]);
    const { params } = await rawRequest({ scope: "read" });
    const approve = (over: Record<string, unknown>) => ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "read", expiresInDays: 90, ...over });
    expect((await approve({ level: "write" })).statusCode).toBe(400);
    expect((await approve({ expiresInDays: 1 })).statusCode).toBe(400);
    expect((await approve({ workspaceId: guestOnly })).statusCode).toBe(403);
    expect((await approve({ workspaceId: "w_nosuch" })).statusCode).toBe(403);
    const mcpOff = await approve({ workspaceId: off });
    expect([mcpOff.statusCode, mcpOff.json()]).toEqual([403, { error: "that workspace doesn't let members connect their own AI tools" }]);
    const workspaces = json<{ account: { workspaces: Array<{ id: string }> } }>(await ben.call("POST", "/api/oauth/authorize/check", { params })).account.workspaces.map((w) => w.id);
    expect(workspaces).toContain(off);
    expect(workspaces).not.toContain(guestOnly);
    for (let i = 0; i < MAX_TOKENS; i++) await makeToken(pool, { userId: ben.id, workspaceId: WS, role: "member" }, { name: `t${i}`, level: "read" });
    expect((await approve({})).statusCode).toBe(409);
  });

  it("the token endpoint refuses a wrong verifier, client or redirect, an unknown grant, a repeated parameter, and no client", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const form = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" };
    const refused = async (over: Record<string, string>, error: string) => {
      const res = await token({ ...form, ...over });
      expect([res.statusCode >= 400, res.json<{ error: string }>().error], JSON.stringify(over)).toEqual([true, error]);
      expect(res.headers["access-control-allow-origin"]).toBe("*");
    };
    await refused({ code_verifier: pkce().verifier }, "invalid_grant");
    await refused({ code_verifier: "short" }, "invalid_request");
    await refused({ client_id: "cli_someoneelse000000000" }, "invalid_grant");
    await refused({ redirect_uri: "https://agent.example/other" }, "invalid_grant");
    await refused({ resource: "https://elsewhere.example/mcp" }, "invalid_target");
    await refused({ grant_type: "password" }, "unsupported_grant_type");
    await refused({ code: "fwc_nope" }, "invalid_grant");
    const missing = await token({ grant_type: "authorization_code", code, code_verifier: verifier });
    expect([missing.statusCode, missing.json<{ error: string }>().error]).toEqual([401, "invalid_client"]);
    const twice = await app.inject({ method: "POST", url: "/api/oauth/token", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: `${new URLSearchParams(form)}&code=again` });
    expect(twice.json<{ error: string }>().error).toBe("invalid_request");
    // None of those used the code up.
    expect((await token(form)).statusCode).toBe(200);
  });

  it("a code used twice ends the connection it made; codes and refresh tokens are never bearer tokens", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const form = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" };
    const first = (await token(form)).json<{ access_token: string; refresh_token: string }>();
    expect((await checkToken(pool, first.access_token)).userId).toBe(ben.id);
    const again = await token(form);
    expect(again.json<{ error: string }>().error).toBe("invalid_grant");
    await expect(checkToken(pool, first.access_token)).rejects.toMatchObject({ status: 401 });
    for (const bearer of [code, first.refresh_token]) {
      expect((await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, payload: {} })).statusCode).toBe(401);
    }
  });

  it("a spent code sent again by another app, or without its verifier, is refused and ends nothing (M7 PR 6)", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const form = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" };
    const first = (await token(form)).json<{ access_token: string }>();
    const other = (await registerClient()).json<{ client_id: string }>().client_id;
    for (const replay of [{ ...form, client_id: other }, { ...form, code_verifier: pkce().verifier }]) {
      expect((await token(replay)).json()).toMatchObject({ error: "invalid_grant" });
    }
    expect((await checkToken(pool, first.access_token)).userId).toBe(ben.id);
  });

  it("revoking, MCP off and leaving stop a connection at once, its refresh token included", async () => {
    const ben = await signedIn("member");
    const owner = await signedIn("owner");
    const provider = new TestProvider();
    const tokens = await connectThrough(provider, ben);
    await pool.query("UPDATE app.ai_setting SET mcp_enabled = false WHERE workspace_id = $1", [WS]);
    await expect(checkToken(pool, tokens.access_token)).rejects.toMatchObject({ status: 403 });
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: provider.info!.client_id })).json()).toMatchObject({ error: "invalid_grant", error_description: "MCP is off in this workspace" });
    await pool.query("UPDATE app.ai_setting SET mcp_enabled = true WHERE workspace_id = $1", [WS]);
    const connection = json<{ everyone: Array<{ id: string }> }>(await owner.call("GET", "/api/tokens", undefined, { "x-workspace-id": WS })).everyone[0]!.id;
    expect((await owner.call("DELETE", `/api/tokens/${connection}`, undefined, { "x-workspace-id": WS })).statusCode).toBe(204);
    await expect(checkToken(pool, tokens.access_token)).rejects.toMatchObject({ status: 401 });
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: provider.info!.client_id })).json<{ error: string }>().error).toBe("invalid_grant");
    // Leaving: a new connection, then removed from the workspace.
    const second = await connectThrough(new TestProvider(), ben);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [WS, ben.id]);
    await expect(checkToken(pool, second.access_token)).rejects.toMatchObject({ status: 401 });
  });

  it("registration refuses other redirects, secrets, other grants and non-objects, and limits each address", async () => {
    const bad: Array<Record<string, unknown>> = [
      { redirect_uris: ["http://agent.example/cb"] },
      { redirect_uris: ["https://agent.example/cb#frag"] },
      { redirect_uris: ["javascript:alert(1)"] },
      { redirect_uris: ["cursor://callback"] },
      { redirect_uris: [] },
      { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) },
      { token_endpoint_auth_method: "client_secret_basic" },
      { grant_types: ["client_credentials"] },
      { response_types: ["token"] },
      { client_name: "" },
      { client_name: "Bad‮name" },
    ];
    for (const body of bad) {
      const res = await registerClient(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(["invalid_redirect_uri", "invalid_client_metadata"]).toContain(res.json<{ error: string }>().error);
    }
    const notObject = await app.inject({ method: "POST", url: "/api/oauth/register", headers: { "x-real-ip": "10.20.0.9", "content-type": "application/json" }, payload: "[]" });
    expect(notObject.statusCode).toBe(400);
    for (let i = 0; i < REGISTER_PER_ADDRESS; i++) expect((await registerClient({}, "10.21.0.1")).statusCode).toBe(201);
    const over = await registerClient({}, "10.21.0.1");
    expect([over.statusCode, over.json<{ error: string }>().error]).toEqual([429, "too_many"]);
    // Another address still registers.
    expect((await registerClient({}, "10.21.0.2")).statusCode).toBe(201);
  });
  it("refuses odd requests: parameters that aren't text or an object, missing fields, JSON at the token endpoint", async () => {
    const ben = await signedIn("member");
    const { client, params } = await rawRequest();
    // The routes take text only; checkRequest refuses anything else on its own too.
    for (const over of [{ state: 5 }, { scope: ["read"] }]) {
      expect((await checkRequest(pool, metadata, ISSUER, { ...params, ...over } as never)).kind, JSON.stringify(over)).toBe("back");
    }
    for (const body of [{ params: "x" }, { params: null }, { params: [] }, {}, { params: { ...params, scope: ["read"] } }]) {
      expect((await ben.call("POST", "/api/oauth/authorize/check", body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const badApprove = await ben.call("POST", "/api/oauth/authorize/approve", { params: { ...params, response_type: "token" }, workspaceId: WS, level: "read", expiresInDays: 7 });
    expect(badApprove.statusCode).toBe(400);
    for (const form of [{ grant_type: "authorization_code", client_id: client }, { grant_type: "refresh_token", client_id: client }, { grant_type: "authorization_code", client_id: client, code: `fwc_${"A".repeat(43)}`, code_verifier: pkce().verifier }]) {
      expect((await token(form)).json<{ error: string }>().error, JSON.stringify(form)).toMatch(/^invalid_(grant|request)$/);
    }
    const asJson = await app.inject({ method: "POST", url: "/api/oauth/token", headers: { "content-type": "application/json" }, payload: { grant_type: "refresh_token" } });
    expect([asJson.statusCode, asJson.json<{ error: string }>().error, asJson.headers["access-control-allow-origin"]]).toEqual([400, "invalid_request", "*"]);
    const empty = await app.inject({ method: "POST", url: "/api/oauth/token" });
    expect([empty.statusCode, empty.json<{ error: string }>().error]).toEqual([401, "invalid_client"]);
  });

  it("redeeming checks again: someone who left or became a guest in the minute since approving gets nothing", async () => {
    const ben = await signedIn("member");
    const redeemAfter = async (change: string, who = ben) => {
      const { client, verifier, params } = await rawRequest();
      const code = codeOf(json<{ redirect: string }>(await who.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
      await pool.query(change, [WS, who.id]);
      expect(code, "approved").toMatch(/^fwc_/);
      return token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" });
    };
    const guest = await redeemAfter("UPDATE app.workspace_member SET role = 'guest' WHERE workspace_id = $1 AND user_id = $2");
    expect(guest.json()).toMatchObject({ error: "invalid_grant", error_description: "the person who connected this app can't any more" });
    await pool.query("UPDATE app.workspace_member SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", [WS, ben.id]);
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    // Tokens made in the minute between approving and redeeming count: at the limit, the code makes nothing.
    const have = (await pool.query("SELECT count(*)::int AS n FROM app.api_token WHERE workspace_id = $1 AND user_id = $2 AND revoked_at IS NULL", [WS, ben.id])).rows[0].n as number;
    for (let i = have; i < MAX_TOKENS; i++) await makeToken(pool, { userId: ben.id, workspaceId: WS, role: "member" }, { name: `t${i}`, level: "read" });
    const full = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" });
    expect(full.json()).toMatchObject({ error: "invalid_grant", error_description: `the person has ${MAX_TOKENS} tokens and connected apps there` });
    const left = await redeemAfter("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", await signedIn("member"));
    expect(left.json<{ error: string }>().error).toBe("invalid_grant");
  });

  it("a client with one registered redirect may leave redirect_uri out; with several it may not", async () => {
    const ben = await signedIn("member");
    const one = await rawRequest();
    const { redirect_uri: _, ...without } = one.params;
    expect(json(await ben.call("POST", "/api/oauth/authorize/check", { params: without }))["state"]).toBe("ok");
    const two = json<{ client_id: string }>(await registerClient({ redirect_uris: ["https://agent.example/cb", "https://agent.example/cb2"] })).client_id;
    expect(json(await ben.call("POST", "/api/oauth/authorize/check", { params: { ...without, client_id: two } }))["state"]).toBe("untrusted");
  });

  it("an access token nobody was given is refused while real connections exist; a registered app is never shown as verified", async () => {
    const ben = await signedIn("member");
    await connectThrough(new TestProvider(), ben);
    await expect(checkToken(pool, `fwo_${randomBytes(32).toString("base64url")}`)).rejects.toMatchObject({ status: 401 });
    const { params } = await rawRequest();
    expect(json(await ben.call("POST", "/api/oauth/authorize/check", { params }))).toMatchObject({
      state: "ok",
      app: { name: "Raw", from: { kind: "registered" }, verified: false },
      redirect: { host: "agent.example", loopback: false },
    });
    // A document that sends people to another host than its own isn't verified either.
    const url = "https://docs.example/agent.json";
    documents.set(url, { client_id: url, client_name: "Elsewhere", redirect_uris: ["https://agent.example/cb"] });
    const { challenge } = pkce();
    const other = json<{ app: { verified: boolean } }>(await ben.call("POST", "/api/oauth/authorize/check", { params: { client_id: url, redirect_uri: "https://agent.example/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256" } }));
    expect(other.app.verified).toBe(false);
    expect((await ben.call("POST", "/api/oauth/authorize/deny", { params }, { origin: "https://evil.example" })).statusCode).toBe(403);
  });

  it("two redemptions of one code at once make one connection at most", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const form = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" };
    const answers = await Promise.all([token(form), token(form), token(form)]);
    expect(answers.filter((a) => a.statusCode === 200).length).toBeLessThanOrEqual(1);
    const live = (await pool.query("SELECT count(*)::int AS n FROM app.api_token WHERE registered_client = $1 AND revoked_at IS NULL", [client])).rows[0].n as number;
    expect(live).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.api_token WHERE registered_client = $1", [client])).rows[0].n).toBe(1);
  });

  it("a retried refresh stops the pair the first try made; that pair's refresh token, used later, ends the connection", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const t0 = new Date();
    const first = await redeemCode(pool, ISSUER, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" }, t0);
    const refresh = { grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: client };
    const a = await redeemRefresh(pool, ISSUER, refresh, new Date(t0.getTime() + 1000));
    const b = await redeemRefresh(pool, ISSUER, refresh, new Date(t0.getTime() + 2000));
    const c = await redeemRefresh(pool, ISSUER, refresh, new Date(t0.getTime() + 3000));
    const at = new Date(t0.getTime() + 4000);
    // Only the newest pair is live.
    await expect(checkToken(pool, a.access_token, at)).rejects.toMatchObject({ status: 401 });
    await expect(checkToken(pool, b.access_token, at)).rejects.toMatchObject({ status: 401 });
    expect((await checkToken(pool, c.access_token, at)).userId).toBe(ben.id);
    // A stopped pair's refresh token, after the grace, is a copy in other hands: the connection ends.
    await expect(redeemRefresh(pool, ISSUER, { ...refresh, refresh_token: a.refresh_token! }, new Date(t0.getTime() + (RETRY_GRACE_S + 5) * 1000))).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(checkToken(pool, c.access_token, at)).rejects.toMatchObject({ status: 401 });
  });

  it("once the pair a refresh made has been used, the old refresh token is refused even within the grace, and the connection ends", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const t0 = new Date();
    const first = await redeemCode(pool, ISSUER, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" }, t0);
    const refresh = { grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: client };
    const next = await redeemRefresh(pool, ISSUER, refresh, new Date(t0.getTime() + 1000));
    const after = await redeemRefresh(pool, ISSUER, { ...refresh, refresh_token: next.refresh_token! }, new Date(t0.getTime() + 2000));
    await expect(redeemRefresh(pool, ISSUER, refresh, new Date(t0.getTime() + 3000))).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(checkToken(pool, after.access_token, new Date(t0.getTime() + 4000))).rejects.toMatchObject({ status: 401 });
  });
  it("as served, never fetches a metadata document from its own site, and logs why", async () => {
    const logged: string[] = [];
    // A public name for the site, so only the own-site rule can refuse it before any lookup.
    const SITE = "https://workspace.example";
    const own = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: SITE, mail });
    await own.ready();
    const spy = own.log.info.bind(own.log);
    own.log.info = ((obj: unknown, msg?: string) => {
      if (typeof obj === "object" && obj !== null && "oauthClientDocument" in obj) logged.push(String((obj as unknown as { reason: string }).reason));
      return spy(obj as never, msg as never);
    }) as typeof own.log.info;
    const { challenge } = pkce();
    const res = await own.inject({
      method: "POST",
      url: "/api/oauth/authorize/check",
      headers: { origin: SITE, "x-real-ip": "10.50.0.1" },
      payload: { params: { client_id: `${SITE}/client.json`, redirect_uri: `${SITE}/cb`, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" } },
    });
    expect(res.json()).toMatchObject({ state: "untrusted" });
    await own.close();
    expect(logged).toEqual(["address refused"]);
  });
});

/** Approves `params` for a member and redeems the code at the token endpoint (M7 PR 6f). */
async function connectApp(params: Record<string, string>, verifier: string, client: string) {
  const ben = await signedIn("member");
  const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 30 })).redirect);
  const answer = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb", resource: RESOURCE });
  return { ben, answer, body: json<Record<string, unknown>>(answer) };
}
/** An authorization request for a client named by a metadata document with these grant types (absent if undefined). */
function documentRequest(grants: unknown, url = `https://agent.example/grants-${randomBytes(4).toString("hex")}.json`) {
  documents.set(url, { client_id: url, client_name: "Doc Agent", redirect_uris: ["https://agent.example/cb"], ...(grants === undefined ? {} : { grant_types: grants }) });
  const { verifier, challenge } = pkce();
  return { client: url, verifier, params: { client_id: url, redirect_uri: "https://agent.example/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: RESOURCE } };
}
const grantTypesOf = async (client: string) => (await pool.query<{ grant_types: string[] }>("SELECT grant_types FROM app.oauth_client WHERE id = $1", [client])).rows[0]!.grant_types;

describe("positive, grant types (M7 PR 6f)", () => {
  it("keeps a registered client's grant types: without refresh_token, no refresh token, and the connection ends with its access token", async () => {
    const registered = await registerClient({ grant_types: ["authorization_code"] });
    expect(json<{ grant_types: string[] }>(registered).grant_types).toEqual(["authorization_code"]);
    const client = json<{ client_id: string }>(registered).client_id;
    expect(await grantTypesOf(client)).toEqual(["authorization_code"]);
    const { verifier, challenge } = pkce();
    const params = { client_id: client, redirect_uri: "https://agent.example/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: RESOURCE };
    const { answer, body } = await connectApp(params, verifier, client);
    expect(answer.statusCode).toBe(200);
    expect(body).not.toHaveProperty("refresh_token");
    expect(body["expires_in"]).toBe(ACCESS_S);
    const row = (await pool.query<{ expires_at: Date; refreshable: boolean; created_at: Date }>("SELECT expires_at, refreshable, created_at FROM app.api_token WHERE registered_client = $1", [client])).rows[0]!;
    expect(row.refreshable).toBe(false);
    expect(row.expires_at.getTime() - row.created_at.getTime()).toBe(ACCESS_S * 1000);
    const grant = (await pool.query<{ refresh_hash: Buffer | null; refresh_expires: Date; access_expires: Date }>("SELECT g.refresh_hash, g.refresh_expires, g.access_expires FROM app.oauth_grant_token g JOIN app.api_token t ON t.id = g.connection WHERE t.registered_client = $1", [client])).rows[0]!;
    expect(grant.refresh_hash).toBeNull();
    expect(grant.refresh_expires.getTime()).toBe(grant.access_expires.getTime());
    expect((await checkToken(pool, body["access_token"] as string)).tokenName).toBe("Raw (connected app)");
  });

  it("keeps both for a client registered with both, or with none named, and its connections refresh", async () => {
    for (const body of [{ grant_types: ["authorization_code", "refresh_token"] }, {}]) {
      const registered = await registerClient(body);
      expect(json<{ grant_types: string[] }>(registered).grant_types).toEqual(["authorization_code", "refresh_token"]);
      const client = json<{ client_id: string }>(registered).client_id;
      expect(await grantTypesOf(client)).toEqual(["authorization_code", "refresh_token"]);
    }
    const { client, verifier, params } = await rawRequest();
    const first = json<{ refresh_token: string }>((await connectApp(params, verifier, client)).answer);
    expect((await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: client, resource: RESOURCE })).statusCode).toBe(200);
  });

  it("reads a metadata document's grant types, keeping the ones it offers", async () => {
    const ben = await signedIn("member");
    const refreshes = async (grants: unknown) => json<{ app: { refreshes: boolean } }>(await ben.call("POST", "/api/oauth/authorize/check", { params: documentRequest(grants).params })).app.refreshes;
    expect(await refreshes(undefined)).toBe(true);
    expect(await refreshes(["authorization_code", "refresh_token"])).toBe(true);
    expect(await refreshes(["refresh_token", "authorization_code"])).toBe(true);
    expect(await refreshes(["authorization_code"])).toBe(false);
    expect(await refreshes(["authorization_code", "client_credentials", "urn:ietf:params:oauth:grant-type:device_code"])).toBe(false);
  });

  it("connects a document's client that can't refresh for an hour, with no refresh token", async () => {
    const { client, verifier, params } = documentRequest(["authorization_code"]);
    const { answer, body } = await connectApp(params, verifier, client);
    expect(answer.statusCode).toBe(200);
    expect(body).not.toHaveProperty("refresh_token");
    const row = (await pool.query<{ expires_at: Date; created_at: Date; refreshable: boolean }>("SELECT expires_at, created_at, refreshable FROM app.api_token WHERE client_id = $1", [client])).rows[0]!;
    expect([row.refreshable, row.expires_at.getTime() - row.created_at.getTime()]).toEqual([false, ACCESS_S * 1000]);
  });

  it("still refreshes for a client stored before grant types were kept", async () => {
    const client = `cli_${randomBytes(12).toString("base64url")}`;
    await pool.query("INSERT INTO app.oauth_client (id, name, redirect_uris, registered_from) VALUES ($1, 'Old', ARRAY['https://agent.example/cb'], '10.20.0.1')", [client]);
    const { verifier, challenge } = pkce();
    const params = { client_id: client, redirect_uri: "https://agent.example/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: RESOURCE };
    const first = json<{ refresh_token?: string }>((await connectApp(params, verifier, client)).answer);
    expect(first.refresh_token).toMatch(/^fwr_/);
    expect((await token({ grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: client, resource: RESOURCE })).statusCode).toBe(200);
  });
});

describe("negative, grant types (M7 PR 6f)", () => {
  it("refuses a metadata document whose grant types leave out authorization_code, or aren't a list of names", async () => {
    const ben = await signedIn("member");
    for (const bad of [["refresh_token"], ["implicit"], [], "authorization_code", [7]]) {
      expect(json<{ state: string }>(await ben.call("POST", "/api/oauth/authorize/check", { params: documentRequest(bad).params })).state, JSON.stringify(bad)).toBe("untrusted");
    }
  });

  it("refuses an approval whose screen showed other than what the app now asks, and takes one that matches", async () => {
    const { params } = documentRequest(["authorization_code"]);
    const ben = await signedIn("member");
    const shown = json<{ app: { refreshes: boolean } }>(await ben.call("POST", "/api/oauth/authorize/check", { params })).app.refreshes;
    expect(shown).toBe(false);
    // The screen was drawn from an older copy that said the app renews its access.
    const refused = await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 30, refreshes: true });
    expect(refused.statusCode).toBe(409);
    expect(json<{ error: string }>(refused).error).toMatch(/changed what it asks for/);
    expect((await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 30, refreshes: "false" })).statusCode).toBe(400);
    expect((await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 30, refreshes: shown })).statusCode).toBe(200);
  });

  it("refuses a refresh for a connection that can't refresh with unauthorized_client, after checking the client", async () => {
    const { client, verifier, params } = await rawRequest();
    const first = json<{ refresh_token: string }>((await connectApp(params, verifier, client)).answer);
    // No path stores a refresh token for such a connection now; a row marked so by hand stands for one.
    await pool.query("UPDATE app.api_token SET refreshable = false WHERE registered_client = $1", [client]);
    const other = json<{ client_id: string }>(await registerClient()).client_id;
    const wrongClient = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: other, resource: RESOURCE });
    expect(json<{ error: string }>(wrongClient).error).toBe("invalid_grant");
    const refused = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: client, resource: RESOURCE });
    expect(refused.statusCode).toBe(400);
    expect(json<{ error: string }>(refused).error).toBe("unauthorized_client");
  });

  it("still refuses registration with grant types it doesn't offer, as before", async () => {
    for (const grants of [["implicit"], ["refresh_token"], ["authorization_code", "client_credentials"], [], "authorization_code"]) {
      const res = await registerClient({ grant_types: grants });
      expect(res.statusCode, JSON.stringify(grants)).toBe(400);
      expect(json<{ error: string }>(res).error).toBe("invalid_client_metadata");
    }
  });
});

describe("edge cases, grant types (M7 PR 6f)", () => {
  it("stores grant types in one order, once each, however they were sent", async () => {
    for (const [sent, kept] of [
      [["refresh_token", "authorization_code"], ["authorization_code", "refresh_token"]],
      [["authorization_code", "authorization_code"], ["authorization_code"]],
      [["authorization_code", "refresh_token", "refresh_token", "authorization_code"], ["authorization_code", "refresh_token"]],
    ] as const) {
      const registered = await registerClient({ grant_types: sent });
      expect(registered.statusCode, JSON.stringify(sent)).toBe(201);
      expect(json<{ grant_types: string[] }>(registered).grant_types).toEqual(kept);
      expect(await grantTypesOf(json<{ client_id: string }>(registered).client_id)).toEqual(kept);
    }
  });

  it("fixes what an approval may do when it is made, whatever the client's grant types are by the time it is redeemed", async () => {
    const { client, verifier, params } = await rawRequest();
    const ben = await signedIn("member");
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 30 })).redirect);
    await pool.query("UPDATE app.oauth_client SET grant_types = ARRAY['authorization_code'] WHERE id = $1", [client]);
    const body = json<Record<string, unknown>>(await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb", resource: RESOURCE }));
    expect(body).toHaveProperty("refresh_token");
    // The next approval goes by what the client may do now.
    const later = await rawRequest();
    await pool.query("UPDATE app.oauth_client SET grant_types = ARRAY['authorization_code'] WHERE id = $1", [later.client]);
    expect((await connectApp(later.params, later.verifier, later.client)).body).not.toHaveProperty("refresh_token");
  });

  it("goes by the approval when a metadata document changes before its code is redeemed", async () => {
    const url = "https://agent.example/changing.json";
    const { verifier, params } = documentRequest(["authorization_code"], url);
    const ben = await signedIn("member");
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 30 })).redirect);
    documents.set(url, { client_id: url, client_name: "Doc Agent", redirect_uris: ["https://agent.example/cb"] });
    const body = json<Record<string, unknown>>(await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: url, redirect_uri: "https://agent.example/cb", resource: RESOURCE }));
    expect(body).toHaveProperty("access_token");
    expect(body).not.toHaveProperty("refresh_token");
  });

  it("prunes a grant without a refresh token once its access token has ended, not before", async () => {
    const { client, verifier, params } = documentRequest(["authorization_code"]);
    await connectApp(params, verifier, client);
    const grant = (await pool.query<{ id: string; access_expires: Date }>("SELECT g.id, g.access_expires FROM app.oauth_grant_token g JOIN app.api_token t ON t.id = g.connection WHERE t.client_id = $1", [client])).rows[0]!;
    const present = async () => (await pool.query("SELECT 1 FROM app.oauth_grant_token WHERE id = $1", [grant.id])).rowCount;
    await pruneGrants(pool, new Date(grant.access_expires.getTime() - 1000));
    expect(await present()).toBe(1);
    await pruneGrants(pool, new Date(grant.access_expires.getTime() + 1000));
    expect(await present()).toBe(0);
  });

  it("stops counting an hour's connection toward the limit once its hour is over", async () => {
    const ben = await signedIn("member");
    const full = async (now?: Date) => (await consentWorkspaces(pool, ben.id, now)).find((w) => w.id === WS)!.full;
    for (let i = 0; i < MAX_TOKENS; i++) {
      const { client, verifier, params } = documentRequest(["authorization_code"]);
      const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 30 })).redirect);
      expect((await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb", resource: RESOURCE })).statusCode).toBe(200);
    }
    expect(await full()).toBe(true);
    expect(await full(new Date(Date.now() + (ACCESS_S + 60) * 1000))).toBe(false);
  });
});

describe("edge cases", () => {
  it("a loopback IP's port may differ, localhost's may not; a known client with a loopback redirect isn't verified", async () => {
    const url = "https://agent.example/cli.json";
    documents.set(url, { client_id: url, client_name: "CLI", redirect_uris: ["http://127.0.0.1/callback", "http://localhost:3000/cb"] });
    const ben = await signedIn("member");
    const { challenge } = pkce();
    const params = { client_id: url, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" };
    const check = async (redirect_uri: string) => json<{ state: string; app?: { verified: boolean }; redirect?: { loopback: boolean } }>(await ben.call("POST", "/api/oauth/authorize/check", { params: { ...params, redirect_uri } }));
    const loop = await check("http://127.0.0.1:51234/callback");
    expect(loop).toMatchObject({ state: "ok", app: { verified: false }, redirect: { loopback: true } });
    expect((await check("http://127.0.0.1:51234/other")).state).toBe("untrusted");
    expect((await check("http://localhost:3000/cb")).state).toBe("ok");
    expect((await check("http://localhost:3001/cb")).state).toBe("untrusted");
  });

  it("scopes it doesn't know are ignored; the highest level asked is the most it may get, and none means read and write", async () => {
    const ben = await signedIn("member");
    const level = async (scope?: string) => {
      const { params } = await rawRequest(scope === undefined ? {} : { scope });
      return json<{ maxLevel: string }>(await ben.call("POST", "/api/oauth/authorize/check", { params })).maxLevel;
    };
    expect(await level()).toBe("write");
    expect(await level("openid offline_access mcp:tools")).toBe("write");
    expect(await level("read")).toBe("read");
    expect(await level("read trash")).toBe("trash");
  });

  it("approving makes nothing until the code is redeemed, and the same app connected twice is two connections", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const first = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const count = async () => (await pool.query("SELECT count(*)::int AS n FROM app.api_token WHERE workspace_id = $1", [WS])).rows[0].n as number;
    expect(await count()).toBe(0);
    const form = { grant_type: "authorization_code", code: first, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" };
    expect((await token(form)).statusCode).toBe(200);
    const again = pkce();
    const second = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params: { ...params, code_challenge: again.challenge }, workspaceId: WS, level: "read", expiresInDays: 7 })).redirect);
    expect((await token({ ...form, code: second, code_verifier: again.verifier })).statusCode).toBe(200);
    expect(await count()).toBe(2);
  });

  it("a code lasts a minute; an access token an hour; a refresh retried within the grace works, a copy used later ends it", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const form = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" };
    await expect(redeemCode(pool, ISSUER, form, new Date(Date.now() + (CODE_S + 1) * 1000))).rejects.toMatchObject({ code: "invalid_grant", message: "that code has expired" });
    const t0 = new Date();
    const first = await redeemCode(pool, ISSUER, form, t0);
    await expect(checkToken(pool, first.access_token, new Date(t0.getTime() + ACCESS_S * 1000 + 1))).rejects.toMatchObject({ status: 401 });
    const refresh = { grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: client };
    const t1 = new Date(t0.getTime() + 60_000);
    const second = await redeemRefresh(pool, ISSUER, refresh, t1);
    const retry = await redeemRefresh(pool, ISSUER, refresh, new Date(t1.getTime() + (RETRY_GRACE_S - 1) * 1000));
    expect(retry.refresh_token).not.toBe(second.refresh_token);
    expect((await checkToken(pool, second.access_token, t1)).userId).toBe(ben.id);
    await expect(redeemRefresh(pool, ISSUER, refresh, new Date(t1.getTime() + (RETRY_GRACE_S + 1) * 1000))).rejects.toMatchObject({ code: "invalid_grant" });
    // The whole connection ended: every pair it had.
    await expect(checkToken(pool, retry.access_token, t1)).rejects.toMatchObject({ status: 401 });
    await expect(redeemRefresh(pool, ISSUER, { ...refresh, refresh_token: retry.refresh_token! }, t1)).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it("a refresh token never outlives its connection, nor is taken from another app or after it expired", async () => {
    const ben = await signedIn("member");
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    const t0 = new Date();
    const first = await redeemCode(pool, ISSUER, { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb" }, t0);
    const row = (await pool.query<{ refresh_expires: Date }>("SELECT refresh_expires FROM app.oauth_grant_token ORDER BY created_at DESC LIMIT 1")).rows[0]!;
    expect(row.refresh_expires.getTime()).toBe(t0.getTime() + 7 * 86_400_000);
    const refresh = { grant_type: "refresh_token", refresh_token: first.refresh_token!, client_id: client };
    await expect(redeemRefresh(pool, ISSUER, { ...refresh, client_id: "cli_other0000000000000" }, t0)).rejects.toMatchObject({ code: "invalid_grant" });
    await expect(redeemRefresh(pool, ISSUER, refresh, new Date(t0.getTime() + 8 * 86_400_000))).rejects.toMatchObject({ code: "invalid_grant", message: "that refresh token has expired" });
    await expect(redeemRefresh(pool, ISSUER, { ...refresh, resource: "https://x.example/mcp" }, t0)).rejects.toMatchObject({ code: "invalid_target" });
  });

  it("a connected app's name fits history's 100 units with its mark, cut at a character", () => {
    expect(connectedName("Claude")).toBe("Claude (connected app)");
    const long = connectedName("😀".repeat(60));
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith(" (connected app)")).toBe(true);
    expect([...long.replace(" (connected app)", "")].every((c) => c === "😀")).toBe(true);
  });

  it("browser-based clients may ask first; the consent check is limited per address", async () => {
    const pre = await app.inject({ method: "OPTIONS", url: "/api/oauth/token", headers: { origin: "https://inspector.example", "access-control-request-method": "POST" } });
    expect([pre.statusCode, pre.headers["access-control-allow-origin"], pre.headers["access-control-allow-credentials"]]).toEqual([204, "*", undefined]);
    const { params } = await rawRequest();
    const look = () => app.inject({ method: "POST", url: "/api/oauth/authorize/check", headers: { origin: ISSUER, "x-real-ip": "10.40.0.1" }, payload: { params } });
    // The limit counts by calendar minute: start well inside one, so all of these land in it.
    if (new Date().getSeconds() > 55) await new Promise((r) => setTimeout(r, (61 - new Date().getSeconds()) * 1000));
    for (let i = 0; i < CHECKS_PER_ADDRESS; i++) expect((await look()).statusCode).toBe(200);
    expect((await look()).statusCode).toBe(429);
  }, 15_000);

  it("the minute limiter counts each key apart and starts again each minute", () => {
    const limit = new MinuteLimiter(2);
    expect([limit.take("a", 0), limit.take("a", 1_000), limit.take("a", 59_999), limit.take("b", 59_999)]).toEqual([true, true, false, true]);
    expect([limit.take("a", 60_000), limit.take("a", 60_001), limit.take("a", 119_999)]).toEqual([true, true, false]);
    // Going back in time is another minute too, never a lockout that lasts.
    expect(limit.take("a", 0)).toBe(true);
  });

  it("sweeps codes and tokens that can't be used, and registered clients nothing names; a connection keeps its client", async () => {
    const ben = await signedIn("member");
    const used = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params: used.params, workspaceId: WS, level: "write", expiresInDays: 7 })).redirect);
    await redeemCode(pool, ISSUER, { grant_type: "authorization_code", code, code_verifier: used.verifier, client_id: used.client, redirect_uri: "https://agent.example/cb" });
    const idle = await rawRequest();
    const later = new Date(Date.now() + 2 * 86_400_000);
    expect(await pruneClients(pool, later)).toBe(1);
    const left = (await pool.query<{ id: string }>("SELECT id FROM app.oauth_client")).rows.map((r) => r.id);
    expect(left).toEqual([used.client]);
    expect(left).not.toContain(idle.client);
    expect(await pruneGrants(pool, new Date(Date.now() + 8 * 86_400_000))).toBeGreaterThanOrEqual(2);
    // This connection's tokens, which lasted 7 days, are gone; the code it used, a day past, too.
    expect((await pool.query("SELECT count(*)::int AS n FROM app.oauth_grant_token g JOIN app.api_token t ON t.id = g.connection WHERE t.workspace_id = $1", [WS])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.oauth_code WHERE workspace_id = $1", [WS])).rows[0].n).toBe(0);
  });
  it("PKCE's lengths: a challenge of exactly 43; a verifier of 43 to 128, not 42 or 129", async () => {
    const ben = await signedIn("member");
    const { params } = await rawRequest();
    for (const challenge of ["A".repeat(42), "A".repeat(44)]) {
      expect(json(await ben.call("POST", "/api/oauth/authorize/check", { params: { ...params, code_challenge: challenge } }))["state"], String(challenge.length)).toBe("back");
    }
    for (const [length, ok] of [[42, false], [43, true], [128, true], [129, false]] as const) {
      const verifier = "v".repeat(length);
      const req = await rawRequest({ code_challenge: createHash("sha256").update(verifier).digest("base64url") });
      const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params: req.params, workspaceId: WS, level: "read", expiresInDays: 7 })).redirect);
      const res = await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: req.client, redirect_uri: "https://agent.example/cb" });
      expect(res.statusCode, `${length}: ${res.body}`).toBe(ok ? 200 : 400);
    }
  });

  it("a state of 500 characters, Unicode included, goes back whole; a resource with a trailing slash is ours", async () => {
    const ben = await signedIn("member");
    const state = `${"é".repeat(250)}${"x".repeat(248)}😀`;
    expect(state.length).toBe(500);
    const { client, verifier, params } = await rawRequest({ state, resource: `${RESOURCE}/` });
    const back = new URL(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "read", expiresInDays: 7 })).redirect);
    expect(back.searchParams.get("state")).toBe(state);
    const res = await token({ grant_type: "authorization_code", code: back.searchParams.get("code")!, code_verifier: verifier, client_id: client, redirect_uri: "https://agent.example/cb", resource: `${RESOURCE}/` });
    expect(res.statusCode, res.body).toBe(200);
  });

  it("a request that left redirect_uri out may leave it out at the token endpoint too, but not name another", async () => {
    const ben = await signedIn("member");
    const exchange = async (redirect: string | undefined) => {
      const { client, verifier, params } = await rawRequest();
      const { redirect_uri: _, ...without } = params;
      const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params: without, workspaceId: WS, level: "read", expiresInDays: 7 })).redirect);
      const form: Record<string, string> = { grant_type: "authorization_code", code, code_verifier: verifier, client_id: client };
      if (redirect !== undefined) form["redirect_uri"] = redirect;
      return token(form);
    };
    expect((await exchange(undefined)).statusCode).toBe(200);
    expect((await exchange("https://agent.example/cb")).statusCode).toBe(200);
    expect((await exchange("https://agent.example/other")).json<{ error: string }>().error).toBe("invalid_grant");
    // Named at authorize, it must be named again.
    const { client, verifier, params } = await rawRequest();
    const code = codeOf(json<{ redirect: string }>(await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "read", expiresInDays: 7 })).redirect);
    expect((await token({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: client })).json<{ error: string }>().error).toBe("invalid_grant");
  });

  it("the sweep leaves a day-old registered client alone while a code for it waits", async () => {
    const ben = await signedIn("member");
    const { client, params } = await rawRequest();
    await ben.call("POST", "/api/oauth/authorize/approve", { params, workspaceId: WS, level: "read", expiresInDays: 7 });
    expect(await pruneClients(pool, new Date(Date.now() + 2 * 86_400_000))).toBe(0);
    expect((await pool.query("SELECT id FROM app.oauth_client")).rows).toEqual([{ id: client }]);
  });
});
