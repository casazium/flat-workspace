import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, editor, needsAnotherLoad, newPage, newWorkspace, saved, signIn, signInWithCode, openSidebar } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * The sidebar on synced rows (M2 PR 10a): pages reach every browser through PowerSync without a reload, a person's
 * rows live in a database of their own on the device, and reconciliation leaves nothing of a page the person can no
 * longer reach, even when access went while the app was closed.
 */

async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, values)).rows;
  } finally {
    await client.end();
  }
}

const userId = async (email: string) => (await sql<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email]))[0]!.id;
/** IndexedDB's databases on this page's origin: page copies (fw1:) and synced rows (fw-rows:). */
const databases = (page: Page) => page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name ?? "").sort());
const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
/** The sidebar's links to pages, without the footer's links to screens such as Import (M4 PR 3). */
const pageLinks = (page: Page) => sidebar(page).locator('a[href^="/p/"]');

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a page made and renamed in one browser shows in another's sidebar without a reload", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    await expect(pageLinks(b.page)).toHaveCount(0);
    await newPage(a.page);
    await expect(sidebar(b.page).getByRole("link", { name: "Untitled" })).toBeVisible();
    await a.page.getByLabel("Page title").fill("Roadmap");
    await a.page.getByLabel("Page title").press("Enter");
    await expect(sidebar(b.page).getByRole("link", { name: "Roadmap" })).toBeVisible();
    await expect(sidebar(a.page).getByRole("link", { name: "Roadmap" })).toBeVisible();
  });
});

test.describe("negative", () => {
  test("a member removed while the app is closed finds nothing of the workspace on the device when they open it", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const path = await newPage(a.page);
    const b = await signIn(browser, invite, "Grace");
    const grace = await userId(b.email);
    await b.page.goto(path);
    await editor(b.page).waitFor();
    await saved(b.page);
    expect((await databases(b.page)).filter((n) => n.startsWith(`fw1:${grace}:`))).toHaveLength(1);
    // The app closes: a page with no PowerSync and no page socket, on the same origin.
    await b.page.goto("/pricing");
    await sql("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [workspaceId, grace]);
    await b.page.goto("/");
    await expect(b.page.getByRole("heading", { name: "No workspace yet" })).toBeVisible();
    await expect.poll(() => databases(b.page)).toEqual([]);
  });
});

test.describe("edge cases", () => {
  test("two people on one browser keep their rows apart, and signing out leaves nothing of the first's after the next load", async ({ browser }) => {
    needsAnotherLoad();
    const first = newWorkspace(false, "First Studio");
    const second = newWorkspace(false, "Second Lab");
    const a = await signIn(browser, first.invite, "Ada");
    const ada = await userId(a.email);
    await newPage(a.page);
    await expect.poll(async () => (await databases(a.page)).filter((n) => n.startsWith(`fw-rows:${ada}:`))).toHaveLength(1);
    // Grace joins her own workspace in the same browser after Ada signs out.
    await (await openSidebar(a.page)).getByRole("button", { name: "Sign out" }).click();
    await expect(a.page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    // The rows are emptied at once; the file goes when nothing holds it open (Chromium's shared worker does until the
    // page goes), so the next load's sweep deletes it.
    await a.page.reload();
    await expect(a.page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expect.poll(() => databases(a.page)).toEqual([]);
    const email = `grace-${Date.now()}@e2e.test`;
    await a.page.goto(second.invite);
    await signInWithCode(a.page, email);
    await a.page.getByLabel("Your name").fill("Grace");
    await a.page.getByRole("button", { name: "Join" }).click();
    await expect(sidebar(a.page)).toContainText("Second Lab");
    await expect(pageLinks(a.page)).toHaveCount(0);
    const grace = await userId(email);
    await expect.poll(async () => (await databases(a.page)).filter((n) => n.startsWith("fw-rows:"))).toEqual([expect.stringMatching(new RegExp(`^fw-rows:${grace}:`))]);
  });
});
