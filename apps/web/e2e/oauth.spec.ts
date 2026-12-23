import { createHash, randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { closeContexts, newContext, newWorkspace, openScreen, signIn, signInWithCode } from "./helpers.ts";
import { inviteFrom } from "./sharing.ts";

/**
 * Signing in to the MCP server with OAuth (M6 PR 4a; decision 0085), end to end: an AI tool registers itself, sends the
 * person to the consent screen, gets a code back at its loopback address once they choose Connect, and trades it for
 * tokens that work at /mcp. Saying no sends the tool an error and makes nothing; a request that can't be trusted links
 * nowhere. The tool's side is plain HTTP, as any client sends it.
 */
test.afterEach(closeContexts);

let n = 0;
/** A client registered as an AI tool on this computer registers itself, from an address of its own. */
async function register(baseURL: string) {
  const callback = `http://127.0.0.1:${40_000 + (process.pid % 10_000)}/callback`;
  const res = await fetch(`${baseURL}/api/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": `10.77.${process.pid % 250}.${++n % 250}` },
    body: JSON.stringify({ client_name: "E2E Agent", redirect_uris: [callback], token_endpoint_auth_method: "none" }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  return { clientId: ((await res.json()) as { client_id: string }).client_id, callback };
}

function authorizeUrl(baseURL: string, clientId: string, callback: string) {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(`${baseURL}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    client_id: clientId,
    redirect_uri: callback,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "e2e-state",
    resource: `${baseURL}/mcp`,
    scope: "read write",
  }))
    url.searchParams.set(k, v);
  return { url: url.toString(), verifier };
}

/** Where the page sends the tool: caught at its loopback address, which nothing need listen on. */
async function catchCallback(page: Page, callback: string): Promise<() => Promise<URL>> {
  let reached: (url: URL) => void;
  const caught = new Promise<URL>((r) => (reached = r));
  await page.route(`${callback}**`, (route) => {
    reached(new URL(route.request().url()));
    return route.fulfill({ status: 200, contentType: "text/html", body: "<title>Back in the app</title><p>You can close this tab.</p>" });
  });
  return async () => {
    const url = await caught;
    // Until the browser is there too, going anywhere else is interrupted by it.
    await page.waitForURL(`${callback}**`);
    return url;
  };
}

async function turnMcpOn(page: Page) {
  await openScreen(page, "AI");
  const mcp = page.getByRole("checkbox", { name: "Let members connect their own AI tools" });
  await expect(mcp).not.toBeChecked({ timeout: 30_000 });
  await mcp.click();
  await expect(mcp).toBeChecked();
}

async function whoami(baseURL: string, token: string) {
  const res = await fetch(`${baseURL}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
  });
  const body = await res.text();
  expect(res.status, body).toBe(200);
  const json = body.trimStart().startsWith("{") ? body : /^data: (.*)$/m.exec(body)![1]!;
  return JSON.parse((JSON.parse(json) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as Record<string, unknown>;
}

test.describe("positive", () => {
  test("a member connects an AI tool on the consent screen; its code becomes tokens that work at /mcp", async ({ browser, baseURL }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await turnMcpOn(owner.page);
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    // The tool finds the server from /mcp's challenge, as the MCP SDK's client does.
    const challenge = (await fetch(`${baseURL}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).headers.get("www-authenticate")!;
    const resourceMetadata = /resource_metadata="([^"]+)"/.exec(challenge)![1]!;
    const resource = (await (await fetch(resourceMetadata)).json()) as { authorization_servers: string[] };
    const server = (await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as { authorization_endpoint: string; token_endpoint: string };
    expect(server.authorization_endpoint).toBe(`${baseURL}/oauth/authorize`);
    const { clientId, callback } = await register(baseURL!);
    const { url, verifier } = authorizeUrl(baseURL!, clientId, callback);
    const back = await catchCallback(mel.page, callback);
    await mel.page.goto(url);
    await expect(mel.page.getByRole("heading", { name: "Connect “E2E Agent”?" })).toBeVisible({ timeout: 30_000 });
    await expect(mel.page.getByText(mel.email)).toBeVisible();
    await expect(mel.page.getByText(/Any program on this computer could have opened this page/)).toBeVisible();
    const form = mel.page.getByRole("form", { name: "Connect E2E Agent" });
    await expect(form.getByRole("radio", { name: "E2E Studio" })).toBeChecked();
    await form.getByRole("radio", { name: "Read", exact: true }).check();
    await form.getByRole("button", { name: "Connect", exact: true }).click();
    const returned = await back();
    expect([returned.searchParams.get("state"), returned.searchParams.get("iss")]).toEqual(["e2e-state", new URL(baseURL!).origin]);
    const exchanged = await fetch(server.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: returned.searchParams.get("code")!, code_verifier: verifier, client_id: clientId, redirect_uri: callback, resource: `${baseURL}/mcp` }),
    });
    const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string; scope: string };
    expect(exchanged.status, JSON.stringify(tokens)).toBe(200);
    expect(tokens.scope).toBe("read");
    expect(await whoami(baseURL!, tokens.access_token)).toMatchObject({ level: "read", role: "member", workspace: { name: "E2E Studio" } });
    // It's on Mel's Tokens screen as a connected app.
    await mel.page.goto(baseURL!);
    await openScreen(mel.page, "Connected AI tools");
    await expect(mel.page.getByRole("listitem", { name: /E2E Agent/ }).getByText(/Connected app, registered itself/)).toBeVisible({ timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("saying no sends the tool access_denied and makes nothing; an unknown client gets no way back", async ({ browser, baseURL }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await turnMcpOn(owner.page);
    const { clientId, callback } = await register(baseURL!);
    const back = await catchCallback(owner.page, callback);
    await owner.page.goto(authorizeUrl(baseURL!, clientId, callback).url);
    await owner.page.getByRole("button", { name: "Don't connect" }).click({ timeout: 30_000 });
    const returned = await back();
    expect([returned.searchParams.get("error"), returned.searchParams.get("state")]).toEqual(["access_denied", "e2e-state"]);
    await owner.page.waitForURL(`${callback}**`);
    await owner.page.goto(authorizeUrl(baseURL!, "cli_nobodyregisteredthis", callback).url);
    await expect(owner.page.getByRole("heading", { name: "Can't connect this app" })).toBeVisible({ timeout: 30_000 });
    await expect(owner.page.getByRole("main").getByRole("link")).toHaveCount(0);
    await owner.page.goto(baseURL!);
    await openScreen(owner.page, "Connected AI tools");
    // Once the screen has loaded, so the count can't pass before the list is there.
    await expect(owner.page.getByRole("region", { name: "Connected AI tools" }).getByLabel("Name")).toBeVisible({ timeout: 30_000 });
    await expect(owner.page.getByText("E2E Agent")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("someone signed out signs in on the consent screen and is asked about the same request", async ({ browser, baseURL }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await turnMcpOn(owner.page);
    const { clientId, callback } = await register(baseURL!);
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.goto(authorizeUrl(baseURL!, clientId, callback).url);
    await expect(page.getByRole("heading", { name: "Sign in to connect E2E Agent" })).toBeVisible({ timeout: 30_000 });
    await signInWithCode(page, owner.email);
    await expect(page.getByRole("heading", { name: "Connect “E2E Agent”?" })).toBeVisible({ timeout: 30_000 });
  });
});
