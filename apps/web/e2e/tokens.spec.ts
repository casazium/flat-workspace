import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { closeContexts, newWorkspace, openSidebar, signIn } from "./helpers.ts";
import { inviteFrom, query } from "./sharing.ts";

/**
 * API tokens (M6 PR 3a; docs/design/m6-ai-mcp.md, "API tokens"; decision 0083). A member makes a token on the Tokens
 * screen while MCP is on and sees it once; the server keeps its hash only; an owner sees and revokes everyone's.
 * These tests turn MCP on in the database; e2e/mcp.spec.ts turns it on with the AI screen's switch (PR 3b).
 */
const mcp = (workspaceId: string, on: boolean) =>
  query("INSERT INTO app.ai_setting (workspace_id, mcp_enabled) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET mcp_enabled = $2", [workspaceId, on]);
const stored = (workspaceId: string) =>
  query<{ name: string; hash: Buffer; revoked: boolean }>("SELECT name, hash, revoked_at IS NOT NULL AS revoked FROM app.api_token WHERE workspace_id = $1 ORDER BY created_at", [workspaceId]);
const screen = (page: Page) => page.getByRole("region", { name: "Tokens" });

async function openTokens(page: Page) {
  await (await openSidebar(page)).getByRole("link", { name: "Tokens" }).click({ timeout: 30_000 });
  await expect(screen(page).getByRole("heading", { name: "Tokens", exact: true })).toBeVisible();
}
async function makeToken(page: Page, name: string) {
  await screen(page).getByLabel("Name").fill(name);
  await screen(page).getByRole("button", { name: "Make token" }).click();
  const shown = screen(page).getByLabel(`Your new token, “${name}”`);
  await expect(shown).toHaveValue(/^fw_[A-Za-z0-9_-]{43}$/, { timeout: 30_000 });
  return shown.inputValue();
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a member makes a token, sees it once, and the server keeps only its hash", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    await mcp(workspaceId, true);
    const owner = await signIn(browser, invite, "Olu");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openTokens(mel.page);
    const token = await makeToken(mel.page, "Claude Code");
    const [row] = await stored(workspaceId);
    expect(row!.name).toBe("Claude Code");
    expect(row!.hash.equals(createHash("sha256").update(token).digest())).toBe(true);
    const holding = () => mel.page.locator("input").evaluateAll((inputs, t) => inputs.some((i) => (i as HTMLInputElement).value === t), token);
    expect(await holding()).toBe(true);
    await screen(mel.page).getByRole("button", { name: "Done" }).click();
    await expect.poll(holding).toBe(false);
    await expect(screen(mel.page).getByRole("listitem", { name: /Claude Code/ })).toContainText(token.slice(0, 9));
    // Opened again, the token itself is nowhere.
    await mel.page.reload();
    await expect(screen(mel.page).getByRole("listitem", { name: /Claude Code/ })).toBeVisible({ timeout: 30_000 });
    expect(await mel.page.content()).not.toContain(token.slice(9));
  });

  test("an owner sees a member's token and revokes it", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    await mcp(workspaceId, true);
    const owner = await signIn(browser, invite, "Olu");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openTokens(mel.page);
    await makeToken(mel.page, "Mel's bot");
    await openTokens(owner.page);
    const row = screen(owner.page).getByRole("listitem", { name: /Mel's bot/ });
    await expect(row).toContainText("Mel");
    await row.getByRole("button", { name: /^Revoke Mel's bot \(fw_/ }).click();
    await screen(owner.page).getByRole("group", { name: /^Revoke Mel's bot \(fw_.*\?$/ }).getByRole("button", { name: "Revoke Mel's bot", exact: true }).click();
    await expect(screen(owner.page).getByText("Nobody else has a token here.")).toBeVisible();
    await expect.poll(async () => (await stored(workspaceId)).map((r) => r.revoked)).toEqual([true]);
  });
});

test.describe("negative", () => {
  test("with MCP off, members can't make tokens, and with AI off too, have no Tokens link", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    await mcp(workspaceId, false);
    const owner = await signIn(browser, invite, "Olu");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    // AI is on in a new workspace: the link is there for what chat did (M6 PR 4b), but no token can be made.
    await openTokens(mel.page);
    await expect(screen(mel.page).getByText(/MCP isn't on in E2E Studio/)).toBeVisible();
    await expect(screen(mel.page).getByRole("form", { name: "Make a token" })).toHaveCount(0);
    await expect(screen(mel.page).getByRole("heading", { name: "What agents did" })).toBeVisible();
    // With AI off as well, opening the app again: once the answer saying so has come, there's no link.
    await query("UPDATE app.ai_setting SET ai_enabled = false WHERE workspace_id = $1", [workspaceId]);
    const answered = mel.page.waitForResponse((r) => new URL(r.url()).pathname === "/api/ai" && r.ok());
    await mel.page.goto("/");
    await answered;
    const sidebar = await openSidebar(mel.page);
    await expect(sidebar.getByRole("link", { name: /^Inbox/ })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "Tokens" })).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a member removed from the workspace loses their tokens", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    await mcp(workspaceId, true);
    const owner = await signIn(browser, invite, "Olu");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openTokens(mel.page);
    await makeToken(mel.page, "Leaving");
    await query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND role = 'member'", [workspaceId]);
    await expect.poll(async () => (await stored(workspaceId)).map((r) => r.revoked)).toEqual([true]);
    await openTokens(owner.page);
    await expect(screen(owner.page).getByText("Nobody else has a token here.")).toBeVisible();
  });
});
