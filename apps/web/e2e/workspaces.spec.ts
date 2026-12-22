import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, editor, madePage, networkSwitch, newWorkspace, openSettings, openSidebar, openWorkspaceMenu, saved, signIn, startNew, type } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/** Making a workspace, two on Free for each person, and renaming one (decision 0129). */

async function rows<T>(text: string, values: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}
const made = (email: string) =>
  rows<{ name: string }>(`SELECT w.name FROM app.workspace w JOIN auth."user" u ON u.id = w.created_by WHERE u.email = $1 AND w.deleted_at IS NULL ORDER BY w.name`, [email]).then((r) => r.map((w) => w.name));

const menuButton = (page: Page) => page.locator(".workspace-menu");
const dialog = (page: Page) => page.getByRole("dialog", { name: "New workspace" });
async function ask(page: Page, name: string): Promise<void> {
  await (await openWorkspaceMenu(page)).getByRole("menuitem", { name: "New workspace…" }).click();
  await expect(dialog(page).getByLabel("Workspace name")).toBeFocused();
  await dialog(page).getByLabel("Workspace name").fill(name);
  await dialog(page).getByRole("button", { name: "Make the workspace" }).click();
}
async function make(page: Page, name: string): Promise<void> {
  await ask(page, name);
  await expect(dialog(page)).toHaveCount(0);
  await expect(menuButton(page)).toHaveText(name);
}
async function titled(page: Page, title: string): Promise<void> {
  await startNew(page, "New page");
  await madePage(page);
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
}
const listed = async (page: Page, title: string) => (await openSidebar(page)).getByRole("link", { name: title, exact: true });

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a member makes a workspace, writes in it, and goes between it and the one they were in", async ({ browser }) => {
    const { page, email } = await signIn(browser, newWorkspace(false, "First Studio").invite, "Ada");
    await titled(page, "Studio plan");
    await make(page, "Side project");
    await expect(await listed(page, "Studio plan")).toHaveCount(0);
    await titled(page, "Side notes");
    await editor(page).waitFor({ timeout: 30_000 });
    await editor(page).click();
    await type(page, "Mine from the start");
    await saved(page);
    await expect((await openSettings(page)).getByRole("link", { name: "Members" })).toBeVisible();
    const menu = await openWorkspaceMenu(page);
    await expect(menu.getByRole("menuitemradio", { name: "Side project" })).toBeChecked();
    await menu.getByRole("menuitemradio", { name: "First Studio" }).click();
    await expect(await listed(page, "Studio plan")).toBeVisible();
    await expect(await listed(page, "Side notes")).toHaveCount(0);
    expect(await made(email)).toEqual(["Side project"]);
  });

  test("a new name reaches everyone in the workspace", async ({ browser }) => {
    const workspace = newWorkspace(false, "First Studio", "owner");
    const olu = await signIn(browser, workspace.invite, "Olu");
    const ada = await signIn(browser, workspace.invite, "Ada");
    await openSettings(olu.page);
    // On a phone General is under the list, at the same address.
    await olu.page.getByLabel("Workspace name").fill("  Fernway   Studio ");
    await olu.page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(olu.page.getByText("Saved", { exact: true })).toBeVisible();
    await expect(menuButton(olu.page)).toHaveText("Fernway Studio");
    await expect(menuButton(ada.page)).toHaveText("Fernway Studio", { timeout: 30_000 });
    expect(await rows("SELECT name FROM app.workspace WHERE id = $1", [workspace.workspaceId])).toEqual([{ name: "Fernway Studio" }]);
  });
});

test.describe("negative", () => {
  test("a third is refused with what to do about it, until one is deleted", async ({ browser }) => {
    const { page, email } = await signIn(browser, newWorkspace().invite, "Ada");
    await make(page, "One");
    await make(page, "Two");
    await ask(page, "Three");
    await expect(dialog(page).getByRole("alert")).toContainText("one person can have 2: delete one, or move one to a paid plan");
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(menuButton(page)).toHaveText("Two");
    await openSettings(page);
    await page.getByRole("button", { name: "Delete Two…" }).click();
    await page.getByLabel(/to confirm/).fill("Two");
    await page.getByRole("button", { name: "Delete the workspace" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "No longer in Two" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "New workspace…" }).click();
    await dialog(page).getByLabel("Workspace name").fill("Three");
    await dialog(page).getByRole("button", { name: "Make the workspace" }).click();
    await expect(menuButton(page)).toHaveText("Three");
    expect(await made(email)).toEqual(["One", "Three"]);
  });

  test("a member has the workspace's name in Settings, and no way to change it", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace(false, "First Studio").invite, "Ada");
    await openSettings(page);
    await expect(page.getByRole("definition").filter({ hasText: "First Studio" })).toBeVisible();
    await expect(page.getByLabel("Workspace name")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("an answer that never came doesn't make a second one", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't route the app's requests (as in templates.spec.ts); the form's tests cover the retry");
    const { page, email } = await signIn(browser, newWorkspace().invite, "Ada");
    let lost = 0;
    // The server makes it; its answer is dropped on the way back.
    await page.route("**/api/workspaces", async (route) => {
      if (lost++ > 0) return route.continue();
      await route.fetch();
      await route.abort();
    });
    await ask(page, "Only one");
    await expect(dialog(page).getByRole("alert")).toContainText("needs a connection");
    expect(await made(email)).toEqual(["Only one"]);
    await dialog(page).getByRole("button", { name: "Make the workspace" }).click();
    await expect(menuButton(page)).toHaveText("Only one");
    expect(await made(email)).toEqual(["Only one"]);
  });

  test("a name given offline shows at once and reaches the server later", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "First Studio", "owner");
    const { context, page } = await signIn(browser, invite, "Olu");
    await openSettings(page);
    await expect(page.getByLabel("Workspace name")).toHaveValue("First Studio");
    const network = await networkSwitch(context);
    await network.off();
    await page.getByLabel("Workspace name").fill("Offline Studio");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(menuButton(page)).toHaveText("Offline Studio");
    expect(await rows("SELECT name FROM app.workspace WHERE id = $1", [workspaceId])).toEqual([{ name: "First Studio" }]);
    await network.on();
    await expect.poll(() => rows("SELECT name FROM app.workspace WHERE id = $1", [workspaceId]), { timeout: 60_000 }).toEqual([{ name: "Offline Studio" }]);
    await expect(menuButton(page)).toHaveText("Offline Studio");
  });
});
