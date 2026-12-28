import { expect, test, type Page } from "@playwright/test";
import { caretAfter, closeContexts, editor, newWorkspace, openScreen, openSettings, openSidebar, saved, signIn, type } from "./helpers.ts";
import { inviteFrom, query, titledPage } from "./sharing.ts";

/**
 * Inline assist (M6 PR 1; docs/design/m6-ai-mcp.md, "Inline assist"), against the stand-in provider (AI_STANDIN=on in
 * stack.ts), which answers with the selection in capitals and takes markers such as [[slow]]. An answer streams into a
 * panel and only Accept puts it in, as an ordinary edit that syncs; every request is metered in app.ai_usage.
 */
const toolbar = (page: Page) => page.getByRole("toolbar", { name: "Selected text" });
const panel = (page: Page) => page.getByRole("region", { name: "Ask AI" });
const usage = (workspaceId: string) =>
  query<{ state: string; feature: string; mode: string; reserved: number; charged: number | null }>(
    "SELECT state, feature, mode, reserved_micros::int AS reserved, charged_micros::int AS charged FROM app.ai_usage WHERE workspace_id = $1 ORDER BY id",
    [workspaceId],
  );

/** An owner's page "Plan" with one line of text, saved, and its id. */
async function planWith(owner: Page, line: string): Promise<string> {
  const planId = await titledPage(owner, "Plan");
  await editor(owner).click();
  await type(owner, line);
  await saved(owner);
  return planId;
}
/** Selects the paragraph holding `text` and asks AI to do `choice` with it. */
async function ask(page: Page, text: string, choice: string) {
  await editor(page).locator("p", { hasText: text }).selectText();
  await toolbar(page).getByRole("button", { name: "Ask AI" }).click();
  await panel(page).getByRole("button", { name: choice }).click();
}
async function openPlan(page: Page, line: string) {
  await (await openSidebar(page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
  await expect(editor(page)).toContainText(line, { timeout: 30_000 });
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("an answer streams into the panel, Accept puts it in for everyone, and it's metered", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openPlan(mel.page, "launch on monday");
    await openPlan(owner.page, "launch on monday");

    await ask(owner.page, "launch on monday", "Improve writing");
    await expect(panel(owner.page)).toContainText("Answers by Claude, through E2E Studio's managed AI");
    await expect(panel(owner.page).locator(".ai-answer")).toHaveText("LAUNCH ON MONDAY");
    // Nothing reaches the page before Accept.
    await expect(editor(mel.page)).toContainText("launch on monday");
    await panel(owner.page).getByRole("button", { name: "Accept" }).click();
    await expect(editor(owner.page)).toContainText("LAUNCH ON MONDAY");
    await expect(editor(mel.page)).toContainText("LAUNCH ON MONDAY", { timeout: 30_000 });
    await expect.poll(() => usage(workspaceId)).toEqual([expect.objectContaining({ state: "settled", feature: "inline", mode: "managed" })]);
    const [row] = await usage(workspaceId);
    expect(row!.charged).toBeGreaterThan(0);
    expect(row!.charged).toBeLessThan(row!.reserved);
  });

  test("owners see the month on the AI screen; a member's AI screen has none of it", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "a line to improve");
    await ask(owner.page, "a line to improve", "Fix spelling and grammar");
    await panel(owner.page).getByRole("button", { name: "Accept" }).click();
    await openScreen(owner.page, "AI");
    await expect(owner.page.getByRole("heading", { name: "AI", exact: true })).toBeVisible();
    await expect(owner.page.getByRole("radio", { name: "Managed by us" })).toBeChecked();
    await expect(owner.page.getByText(/in 1 request\./)).toBeVisible();
    await expect(owner.page.getByRole("cell", { name: "Olu" })).toBeVisible();
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await expect((await openSettings(mel.page)).getByRole("link")).toHaveText(["General", "AI", "Import", "Export", "This device", "Connected AI tools"]);
    await openScreen(mel.page, "AI");
    await expect(mel.page.getByText("The workspace's owners and admins manage it.")).toBeVisible();
    await expect(mel.page.getByRole("radio")).toHaveCount(0);
    await expect(mel.page.getByText(/in 1 request\./)).toHaveCount(0);
  });
});

test.describe("negative", () => {
  test("with AI switched off, members get no Ask AI, in the toolbar or the slash menu", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "nothing to ask");
    await openScreen(owner.page, "AI");
    // The switch changes once the server has saved it.
    await owner.page.getByRole("checkbox", { name: "AI for E2E Studio" }).click();
    await expect(owner.page.getByRole("checkbox", { name: "AI for E2E Studio" })).not.toBeChecked();
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openPlan(mel.page, "nothing to ask");
    await editor(mel.page).locator("p", { hasText: "nothing to ask" }).selectText();
    await expect(toolbar(mel.page).getByRole("button", { name: "Comment" })).toBeVisible();
    await expect(toolbar(mel.page).getByRole("button", { name: "Ask AI" })).toHaveCount(0);
    await editor(mel.page).press("End");
    await editor(mel.page).press("Enter");
    await type(mel.page, "/ai");
    await expect(mel.page.getByRole("listbox", { name: "Turn into" }).getByText("Ask AI")).toHaveCount(0);
    expect(await usage(workspaceId)).toEqual([]);
  });
});

test.describe("edge cases", () => {
  test("Stop ends a slow answer, keeps what came, and charges what was held for it", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "a fairly long line to answer slowly [[slow]]");
    await ask(owner.page, "answer slowly", "Improve writing");
    await expect(panel(owner.page).locator(".ai-answer")).toContainText("A FA");
    await panel(owner.page).getByRole("button", { name: "Stop" }).click();
    await expect(panel(owner.page)).toContainText("The answer stopped before its end.");
    await expect.poll(async () => (await usage(workspaceId))[0]?.state, { timeout: 15_000 }).toBe("charged");
    const [row] = await usage(workspaceId);
    expect(row!.charged).toBe(row!.reserved);
    await panel(owner.page).getByRole("button", { name: "Discard" }).click();
    await expect(editor(owner.page)).toContainText("a fairly long line to answer slowly");
  });

  test("words someone changes while the answer streams get the answer below them", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "slow words here [[slow]]");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openPlan(mel.page, "slow words here");
    await openPlan(owner.page, "slow words here");
    await ask(owner.page, "slow words here", "Improve writing");
    // Mel edits the selected words while the answer is being written: " old" after "slow".
    await caretAfter(mel.page, "slow");
    await type(mel.page, " old");
    await expect(editor(owner.page)).toContainText("slow old words", { timeout: 30_000 });
    await panel(owner.page).getByRole("button", { name: "Accept" }).click({ timeout: 30_000 });
    await expect(owner.page.getByRole("status").filter({ hasText: "changed while the answer was written" })).toBeVisible();
    await expect(editor(owner.page).locator("p")).toHaveText(["slow old words here [[slow]]", "SLOW WORDS HERE"]);
    await expect(editor(mel.page).locator("p")).toHaveText(["slow old words here [[slow]]", "SLOW WORDS HERE"], { timeout: 30_000 });
  });
});

test.describe("positive: another model for the service in use", () => {
  test("an owner changes the model without setting the service up again", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const { page } = await signIn(browser, invite, "Olu");
    await openScreen(page, "AI");
    await page.getByRole("radio", { name: /Another AI service/ }).check();
    await page.getByLabel("The service's address").fill("https://llm.example.com/v1");
    await page.getByRole("button", { name: "Check" }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved. Requests go there from now on.")).toBeVisible();
    await page.getByRole("button", { name: "Change model" }).click();
    const model = page.getByRole("combobox", { name: "Model" });
    await expect(model).toBeFocused();
    const before = await model.inputValue();
    const other = (await model.locator("option").allTextContents()).find((m) => m !== before)!;
    await model.selectOption(other);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Model saved.")).toBeVisible();
    await expect(page.getByText(`Model: ${other}`)).toBeVisible();
    expect(await query("SELECT mode, model, endpoint_url FROM app.ai_setting WHERE workspace_id = $1", [workspaceId])).toEqual([{ mode: "endpoint", model: other, endpoint_url: "https://llm.example.com/v1" }]);
  });
});
