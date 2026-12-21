import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, editor, needsAnotherLoad, networkSwitch, newPage, newWorkspace, saved, signIn, signInWithCode, openSidebar, madePage } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * Page writes through PowerSync's upload queue (M2 PR 10b): pages are made and renamed on the device, even offline,
 * and reach apps/server when the network returns; what the server refuses is listed under "Couldn't save"; and
 * signing out with changes still waiting asks first.
 */

async function sql<T = unknown>(text: string, values: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
/** The sidebar's links to pages, without the footer's links to screens such as Import (M4 PR 3). */
const pageLinks = (page: Page) => sidebar(page).locator('a[href^="/p/"]');
const pageIdOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice("/p/".length));
async function rename(page: Page, title: string) {
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a page made and renamed offline reaches the server when the network returns, and opens its text then", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const network = await networkSwitch(a.context);
    // An empty workspace starts with the templates (M1b PR 4); New page still makes a blank one, offline too.
    await expect(a.page.getByText("No pages yet.", { exact: true })).toBeVisible();
    await network.off();
    await (await openSidebar(a.page)).getByRole("button", { name: "+ New page" }).click();
    await madePage(a.page);
    // On the device at once, but apps/sync can't open a page the server doesn't have yet.
    await expect(a.page.getByRole("status").filter({ hasText: "Saving the new page" })).toBeVisible();
    await rename(a.page, "Offline plan");
    await expect(sidebar(a.page).getByRole("link", { name: "Offline plan" })).toBeVisible();
    await expect(pageLinks(b.page)).toHaveCount(0);
    await network.on();
    await expect(sidebar(b.page).getByRole("link", { name: "Offline plan" })).toBeVisible({ timeout: 30_000 });
    await editor(a.page).waitFor({ timeout: 30_000 });
    await saved(a.page);
    // Opened from the sidebar, not by loading the page again: on Linux CI, WebKit's later loads in a context can stall
    // opening the local database (decision 0026).
    await (await openSidebar(b.page)).getByRole("link", { name: "Offline plan" }).click();
    await expect(b.page).toHaveURL(`/p/${encodeURIComponent(pageIdOf(a.page))}`);
    await expect(b.page.getByLabel("Page title")).toHaveValue("Offline plan");
  });
});

test.describe("negative", () => {
  test("a rename the server refuses is listed under \"Couldn't save\" with its reason, and the page goes", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const network = await networkSwitch(a.context);
    await newPage(a.page);
    const id = pageIdOf(a.page);
    await rename(a.page, "Roadmap");
    await expect(sidebar(a.page).getByRole("link", { name: "Roadmap" })).toBeVisible();
    // On the server before the network goes, so only the rename made offline is refused.
    await expect.poll(async () => (await sql<{ title: string }>("SELECT title FROM app.page WHERE id = $1", [id]))[0]?.title, { timeout: 30_000 }).toBe("Roadmap");
    await network.off();
    await rename(a.page, "Lost rename");
    // Meanwhile the page is deleted on the server, so the rename has nothing to change.
    await sql("DELETE FROM app.page WHERE id = $1", [id]);
    await network.on();
    const list = a.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("The page isn't in the workspace any more.", { timeout: 30_000 });
    await expect(list).toContainText("“Lost rename”");
    // The server's state replaces the device's: the page leaves the sidebar.
    await expect(pageLinks(a.page)).toHaveCount(0);
    await openSidebar(a.page);
    await list.getByRole("button", { name: /^Dismiss/ }).click();
    await expect(list).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("changes waiting when a session ends outlast someone else's sign-in on the same browser, and are sent as their owner's", async ({ browser }) => {
    needsAnotherLoad();
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    const grace = await signIn(browser, invite, "Grace");
    const network = await networkSwitch(ada.context);
    await newPage(ada.page);
    const id = pageIdOf(ada.page);
    await expect.poll(async () => (await sql("SELECT 1 FROM app.page WHERE id = $1", [id])).length, { timeout: 30_000 }).toBe(1);
    await network.off();
    await rename(ada.page, "Written before the session ended");
    await expect(sidebar(ada.page).getByRole("link", { name: "Written before the session ended" })).toBeVisible();
    const title = async () => (await sql<{ title: string }>("SELECT title FROM app.page WHERE id = $1", [id]))[0]?.title;
    await sql(`DELETE FROM auth.session WHERE "userId" = (SELECT id FROM auth."user" WHERE email = $1)`, [ada.email]);
    await network.on();
    await expect(ada.page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 30_000 });
    // Grace uses Ada's browser: she sees what the server has, and nothing of Ada's is sent as hers.
    await signInWithCode(ada.page, grace.email);
    await expect(sidebar(ada.page).getByRole("link", { name: "Untitled" })).toBeVisible({ timeout: 30_000 });
    expect(await title()).not.toBe("Written before the session ended");
    await (await openSidebar(ada.page)).getByRole("button", { name: "Sign out" }).click();
    await expect(ada.page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await signInWithCode(ada.page, ada.email);
    await expect.poll(title, { timeout: 30_000 }).toBe("Written before the session ended");
    // The server recorded it as Ada's, and nothing at all as Grace's, who wrote nothing.
    const writers = await sql<{ email: string }>(`SELECT DISTINCT u.email FROM app.write_ledger l JOIN auth."user" u ON u.id = l.user_id WHERE u.email = ANY($1)`, [[ada.email, grace.email]]);
    expect(writers.map((w) => w.email)).toEqual([ada.email]);
  });

  test("signing out with a change still waiting asks first, and doesn't once it has reached the server", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const network = await networkSwitch(a.context);
    await newPage(a.page);
    await network.off();
    await rename(a.page, "Not yet sent");
    await (await openSidebar(a.page)).getByRole("button", { name: "Sign out" }).click();
    const ask = a.page.getByRole("alertdialog", { name: "Sign out with unsaved changes" });
    await expect(ask).toContainText("1 change on this device hasn't reached the server yet.");
    await ask.getByRole("button", { name: "Stay signed in" }).click();
    await expect(ask).toHaveCount(0);
    await network.on();
    const b = await signIn(browser, invite, "Grace");
    await expect(sidebar(b.page).getByRole("link", { name: "Not yet sent" })).toBeVisible({ timeout: 30_000 });
    await (await openSidebar(a.page)).getByRole("button", { name: "Sign out" }).click();
    await expect(a.page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect(a.page.getByRole("alertdialog")).toHaveCount(0);
  });
});
