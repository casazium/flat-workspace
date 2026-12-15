import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { closeContexts, closeSidebar, newWorkspace, openSidebar, signIn } from "./helpers.ts";
import { inviteFrom, query } from "./sharing.ts";

/**
 * The MCP server (M6 PR 3b; docs/design/m6-ai-mcp.md, "The MCP server"; decision 0084), end to end: an owner turns MCP
 * on with the AI screen's switch, a member makes a token on the Tokens screen, and an AI tool, here plain JSON-RPC as
 * any client sends it, makes a page at /mcp that shows in the member's own sidebar. Once more through the staging
 * Caddyfile itself, run by Caddy, so the deployed route is what's tested.
 */
const tokens = (page: Page) => page.getByRole("region", { name: "Tokens" });

async function turnMcpOn(page: Page) {
  await (await openSidebar(page)).getByRole("link", { name: "AI", exact: true }).click();
  const mcp = page.getByRole("checkbox", { name: /^MCP for / });
  await expect(mcp).not.toBeChecked({ timeout: 30_000 });
  await mcp.click();
  await expect(mcp).toBeChecked();
}
async function makeToken(page: Page, name: string, level: RegExp) {
  await (await openSidebar(page)).getByRole("link", { name: "Tokens" }).click({ timeout: 30_000 });
  await tokens(page).getByLabel("Name").fill(name);
  await tokens(page).getByRole("radio", { name: level }).check();
  await tokens(page).getByRole("button", { name: "Make token" }).click();
  const shown = tokens(page).getByLabel(`Your new token, “${name}”`);
  await expect(shown).toHaveValue(/^fw_/, { timeout: 30_000 });
  return shown.inputValue();
}

/** A 2025-era client's exchange: initialize, then one tool call, each its own stateless POST. */
async function callTool(url: string, token: string, name: string, args: Record<string, unknown>) {
  const post = async (id: number, method: string, params: Record<string, unknown>) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.text();
    // A JSON body, or one server-sent event carrying it.
    const json = body.trimStart().startsWith("{") ? body : /^data: (.*)$/m.exec(body)![1]!;
    return JSON.parse(json) as { result: { content: Array<{ text: string }>; isError?: boolean } };
  };
  await post(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  const answer = await post(2, "tools/call", { name, arguments: args });
  expect(answer.result.isError ?? false, answer.result.content[0]!.text).toBe(false);
  return JSON.parse(answer.result.content[0]!.text) as Record<string, unknown>;
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("an owner turns MCP on, a member's token makes a page through /mcp, and it shows in their sidebar", async ({ browser, baseURL }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await turnMcpOn(owner.page);
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    const token = await makeToken(mel.page, "Claude Code", /read and write/i);
    // The screen says where to point the tool.
    await expect(tokens(mel.page).getByText(`${new URL(baseURL!).origin}/mcp`)).toBeVisible();
    const made = await callTool(`${baseURL}/mcp`, token, "create_page", { title: "Written by an agent", markdown: "Hello from **MCP**" });
    expect(made["pageId"]).toMatch(/^p_/);
    await expect((await openSidebar(mel.page)).getByRole("link", { name: "Written by an agent" })).toBeVisible({ timeout: 30_000 });
    // Recorded as the token's in the activity list (M6 PR 4b)...
    const [row] = await query<{ via: string; token_name: string }>("SELECT via, token_name FROM app.agent_action WHERE page_id = $1", [made["pageId"]]);
    expect(row).toEqual({ via: "mcp", token_name: "Claude Code" });
    // ...which Mel sees on the Tokens screen as their own, and the owner as everyone's, by name.
    // Mel has had the screen open since making the token: Refresh shows what the agent did since. On a phone the page
    // list is over the screen, and closes first.
    await closeSidebar(mel.page);
    await tokens(mel.page).getByRole("button", { name: "Refresh" }).click();
    const mine = mel.page.getByRole("list", { name: "What your agents did" }).getByRole("listitem");
    await expect(mine).toHaveCount(1, { timeout: 30_000 });
    await expect(mine).toContainText("Made a page “Written by an agent”");
    await expect(mine).toContainText("Claude Code");
    await (await openSidebar(owner.page)).getByRole("link", { name: "Tokens" }).click({ timeout: 30_000 });
    await owner.page.getByRole("radio", { name: "Everyone's" }).check();
    await expect(owner.page.getByRole("list", { name: "What everyone's agents did" }).getByRole("listitem")).toContainText("Mel", { timeout: 30_000 });
    // A change to the page's text is the token's in its history (making the page is its first state, not a change).
    await callTool(`${baseURL}/mcp`, token, "append_to_page", { pageId: made["pageId"], markdown: "And a second line" });
    await (await openSidebar(mel.page)).getByRole("link", { name: "Written by an agent" }).click();
    await expect(mel.page.getByRole("textbox").filter({ hasText: "And a second line" })).toBeVisible({ timeout: 30_000 });
    await mel.page.getByRole("button", { name: "History" }).click();
    await expect(mel.page.getByRole("complementary", { name: "Page history" })).toContainText("Changed by an AI tool (Claude Code)", { timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("turned off on the AI screen, every token is refused at once", async ({ browser, baseURL }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await turnMcpOn(owner.page);
    const token = await makeToken(owner.page, "Mine", /^read$/i);
    expect(await callTool(`${baseURL}/mcp`, token, "whoami", {})).toMatchObject({ level: "read" });
    await (await openSidebar(owner.page)).getByRole("link", { name: "AI", exact: true }).click();
    await owner.page.getByRole("checkbox", { name: /^MCP for / }).click();
    await expect(owner.page.getByRole("checkbox", { name: /^MCP for / })).not.toBeChecked();
    const res = await fetch(`${baseURL}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
    expect([res.status, await res.json()]).toEqual([403, { error: "MCP is off in this workspace" }]);
  });
});

test.describe("edge cases", () => {
  // Caddy in Docker in front of this stack's API, with the staging Caddyfile as deployed (its admin endpoint off, so it
  // can't clash with another Caddy on a shared machine). On Linux (CI) it shares the host's network; elsewhere Docker
  // reaches the host through its gateway. Once, not in every browser: Caddy, not the browser, is under test.
  const NAME = `flat-e2e-caddy-${process.pid}`;
  const stopCaddy = () => void spawnSync("docker", ["rm", "-f", NAME], { stdio: "ignore" });
  test.afterEach(stopCaddy);

  test("through the staging Caddyfile, /mcp answers uncompressed with the token, and a missing token is the API's own 401", async ({ browser }, info) => {
    test.skip(info.project.name !== "chromium", "once is enough: Caddy, not the browser, is under test");
    // Without Docker there's no Caddy to test; on CI that's a failure, not a skip.
    const docker = spawnSync("docker", ["version"], { stdio: "ignore" });
    if (process.env["CI"] === undefined) test.skip(docker.status !== 0, "needs Docker");
    else expect(docker.status, "CI's e2e job needs Docker for the Caddy test").toBe(0);
    test.setTimeout(180_000);
    const port = await freePort();
    const staging = readFileSync(new URL("../../../deploy/staging/Caddyfile", import.meta.url), "utf8");
    expect(staging.startsWith("# ") && staging.includes("\n{\n\tservers {")).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "flat-e2e-caddy-"));
    writeFileSync(join(dir, "Caddyfile"), staging.replace("\n{\n\tservers {", "\n{\n\tadmin off\n\tservers {"));
    const network =
      platform() === "linux"
        ? ["--network", "host", "--add-host", "server:127.0.0.1", "-e", `SITE_ADDRESS=:${port}`]
        : ["-p", `127.0.0.1:${port}:80`, "--add-host", "server:host-gateway", "-e", "SITE_ADDRESS=:80"];
    stopCaddy();
    const started = spawnSync("docker", ["run", "-d", "--rm", "--name", NAME, ...network, "-v", `${dir}/Caddyfile:/etc/caddy/Caddyfile:ro`, "caddy:2.10-alpine"], { encoding: "utf8" });
    expect(started.status, started.stderr).toBe(0);
    const url = `http://127.0.0.1:${port}/mcp`;
    await expect.poll(async () => (await fetch(url, { method: "GET" }).catch(() => null))?.status ?? 0, { timeout: 60_000 }).toBe(405);
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await turnMcpOn(owner.page);
    const token = await makeToken(owner.page, "Through Caddy", /move to the trash/i);
    expect(await callTool(url, token, "whoami", {})).toMatchObject({ level: "trash", role: "owner" });
    // A trash token's tool list is several kilobytes, well over the size Caddy starts compressing at; asked for
    // compression, it still comes back uncompressed, so a streamed reply is never held back.
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "accept-encoding": "gzip, zstd" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect((await res.text()).length).toBeGreaterThan(4096);
    // Nothing under /mcp reaches the API: Fastify would answer with its own "not found".
    const under = await fetch(`${url}/anything`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(await under.text()).not.toContain("Route POST:/mcp/anything not found");
    // A missing token is the API's 401, with its challenge, not Caddy's.
    const refused = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    // Through Caddy, the challenge still names where to sign in on this site (no token sent, so no error).
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toMatch(/^Bearer realm="mcp", resource_metadata="http:\/\/[^"]+\/\.well-known\/oauth-protected-resource\/mcp", scope="read write"$/);
    // OAuth (M6 PR 4a): the discovery documents reach the API, any site may read them, and no site may frame the app.
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) {
      const doc = await fetch(`http://127.0.0.1:${port}${path}`);
      expect([doc.status, doc.headers.get("access-control-allow-origin")], path).toEqual([200, "*"]);
      // The stack's own address, as the API knows it (PUBLIC_URL), whichever host Caddy was reached by.
      const body = (await doc.json()) as { resource?: string; issuer?: string };
      expect(body.resource ?? body.issuer, path).toMatch(/^http:\/\/localhost:4321(\/mcp)?$/);
    }
    const tokenEndpoint = await fetch(`http://127.0.0.1:${port}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=refresh_token" });
    expect([tokenEndpoint.status, ((await tokenEndpoint.json()) as { error: string }).error]).toEqual([401, "invalid_client"]);
    const consent = await fetch(`http://127.0.0.1:${port}/oauth/authorize`);
    expect(consent.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(consent.headers.get("x-frame-options")).toBe("DENY");
  });
});

/** A port nothing is listening on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
