import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, editor, needsAnotherLoad, networkSwitch, newWorkspace, saved, signIn, type } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * The Private section and switching workspaces (M2 PR 10c): a member's Private pages reach the server and come back
 * to them alone, and an account in two workspaces switches between them from the sidebar.
 */

async function row<T>(text: string, values: unknown[]): Promise<T | undefined> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows[0] as T | undefined;
  } finally {
    await client.end();
  }
}

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
const privateSection = (page: Page) => sidebar(page).getByRole("region", { name: "Private" });
const pageIdOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice("/p/".length));
/** Opens a path in the app without loading the page again, as following a link inside it does. */
const visit = (page: Page, path: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
async function rename(page: Page, title: string) {
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a Private page reaches the server in its owner's section, and comes back to them after a reload", async ({ browser }) => {
    needsAnotherLoad();
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    await privateSection(a.page).getByRole("button", { name: "New private page" }).click();
    await a.page.waitForURL(/\/p\//);
    const id = pageIdOf(a.page);
    await rename(a.page, "Diary");
    await expect(a.page.getByRole("note")).toHaveText("Private: only you can see this page.");
    await editor(a.page).waitFor({ timeout: 30_000 });
    await editor(a.page).click();
    await type(a.page, "Only mine");
    await saved(a.page);
    // The rename uploads on its own schedule, apart from the text.
    await expect
      .poll(() => row("SELECT scope, owner_id IS NOT NULL AS owned, title FROM app.page WHERE id = $1", [id]), { timeout: 30_000 })
      .toEqual({ scope: "private", owned: true, title: "Diary" });
    await a.page.reload();
    await expect(privateSection(a.page).getByRole("link", { name: "Diary" })).toBeVisible();
    await expect(editor(a.page)).toContainText("Only mine");
  });

  test("an account in two workspaces switches between them, and the one chosen opens again after a reload", async ({ browser }) => {
    needsAnotherLoad();
    const first = newWorkspace(false, "First Studio");
    const second = newWorkspace(false, "Second Lab");
    const a = await signIn(browser, first.invite, "Ada");
    await a.page.getByRole("button", { name: "+ New page" }).click();
    await a.page.waitForURL(/\/p\//);
    await rename(a.page, "Studio plan");
    await expect(sidebar(a.page).getByRole("link", { name: "Studio plan" })).toBeVisible();
    await a.page.goto(second.invite);
    await a.page.getByRole("button", { name: "Join" }).click();
    const switcher = sidebar(a.page).getByRole("combobox", { name: "Workspace" });
    await expect(switcher).toHaveValue(second.workspaceId);
    await expect(sidebar(a.page).getByRole("link", { name: "Studio plan" })).toHaveCount(0);
    await switcher.selectOption({ label: "First Studio" });
    await expect(sidebar(a.page).getByRole("link", { name: "Studio plan" })).toBeVisible();
    await a.page.reload();
    await expect(sidebar(a.page).getByRole("combobox", { name: "Workspace" })).toHaveValue(first.workspaceId);
    await expect(sidebar(a.page).getByRole("link", { name: "Studio plan" })).toBeVisible();
  });
});

test.describe("negative", () => {
  test("another member never gets a Private page, in the sidebar or by its address", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    await privateSection(a.page).getByRole("button", { name: "New private page" }).click();
    await a.page.waitForURL(/\/p\//);
    const id = pageIdOf(a.page);
    await rename(a.page, "Diary");
    await editor(a.page).waitFor({ timeout: 30_000 });
    // A workspace page made after it: once Grace has this one, she would have had the Private one too.
    await a.page.getByRole("button", { name: "+ New page" }).click();
    await a.page.waitForURL((url) => !url.pathname.endsWith(encodeURIComponent(id)));
    await rename(a.page, "Shared");
    await expect(sidebar(b.page).getByRole("link", { name: "Shared" })).toBeVisible({ timeout: 30_000 });
    await expect(sidebar(b.page).getByRole("link", { name: "Diary" })).toHaveCount(0);
    await expect(privateSection(b.page).getByRole("link")).toHaveCount(0);
    await visit(b.page, `/p/${encodeURIComponent(id)}`);
    await expect(b.page.getByText("This page isn't in the workspace. It may be in the trash.")).toBeVisible();
    await expect(editor(b.page)).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a Private page made offline waits on the device, then reaches the server as Private when the network returns", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const network = await networkSwitch(a.context);
    await expect(a.page.getByText("No pages yet. Create one to start writing.")).toBeVisible();
    await network.off();
    await privateSection(a.page).getByRole("button", { name: "New private page" }).click();
    await a.page.waitForURL(/\/p\//);
    const id = pageIdOf(a.page);
    await expect(a.page.getByRole("status").filter({ hasText: "Saving the new page" })).toBeVisible();
    await rename(a.page, "Offline diary");
    await expect(privateSection(a.page).getByRole("link", { name: "Offline diary" })).toBeVisible();
    expect(await row("SELECT id FROM app.page WHERE id = $1", [id])).toBeUndefined();
    await network.on();
    await editor(a.page).waitFor({ timeout: 30_000 });
    await expect.poll(() => row("SELECT scope, title FROM app.page WHERE id = $1", [id]), { timeout: 30_000 }).toEqual({ scope: "private", title: "Offline diary" });
  });
});
