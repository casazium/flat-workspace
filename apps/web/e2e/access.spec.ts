import { expect, test } from "@playwright/test";
import pg from "pg";
import { closeContexts, editor, newPage, newWorkspace, saved, signIn, type } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * Access changes reaching a page that is already open in another browser (M2 PR 6b): apps/server sends a notice when
 * access changes, and apps/sync closes the connections that lost access, which then drop what they showed.
 */

const NO_ACCESS = "You don't have access to this page.";

async function sql<T extends pg.QueryResultRow>(text: string, values: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(text, values)).rows;
  } finally {
    await client.end();
  }
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a page trashed in one browser closes in another that has it open", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const path = await newPage(a.page);
    await editor(a.page).click();
    await type(a.page, "soon in the trash");
    await saved(a.page);
    const b = await signIn(browser, invite, "Grace");
    await b.page.goto(path);
    await expect(editor(b.page)).toContainText("soon in the trash");
    await a.page.getByRole("button", { name: "Move to trash" }).click();
    // apps/sync closes the page (4403) and PowerSync takes it out of the sidebar; whichever comes first, it closes.
    await expect(editor(b.page)).toBeHidden();
    await expect(b.page.getByText("This page isn't in the workspace. It may be in the trash.")).toBeVisible();
    // Its links to pages; the footer's link to the import screen stays.
    await expect(b.page.getByRole("navigation", { name: "Pages" }).locator('a[href^="/p/"]')).toHaveCount(0);
  });
});

test.describe("negative", () => {
  test("the closed page's text stays gone after a reload", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const path = await newPage(a.page);
    await editor(a.page).click();
    await type(a.page, "not for after the trash");
    await saved(a.page);
    const b = await signIn(browser, invite, "Grace");
    await b.page.goto(path);
    await expect(editor(b.page)).toContainText("not for after the trash");
    await a.page.getByRole("button", { name: "Move to trash" }).click();
    await expect(editor(b.page)).toBeHidden();
    await b.page.reload();
    await b.page.getByRole("navigation", { name: "Pages" }).waitFor();
    await expect(b.page.getByText("not for after the trash")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a member removed while their page is open loses it at once, and the other member keeps editing", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const path = await newPage(a.page);
    const b = await signIn(browser, invite, "Grace");
    await b.page.goto(path);
    await editor(b.page).waitFor();
    await saved(b.page);
    // Member removal arrives in a later PR; until then, remove Grace and send the notice apps/server will send.
    const [grace] = await sql<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [b.email]);
    await sql("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [workspaceId, grace!.id]);
    await sql("SELECT pg_notify('fw_access', $1)", [JSON.stringify({ u: [grace!.id] })]);
    // apps/sync closes the page (4403), and PowerSync takes the workspace off the device; either may come first.
    await expect(b.page.getByRole("status").filter({ hasText: NO_ACCESS }).or(b.page.getByRole("heading", { name: "No longer in E2E Studio" }))).toBeVisible();
    await expect(editor(b.page)).toBeHidden();
    await expect(b.page.getByRole("heading", { name: "No longer in E2E Studio" })).toBeVisible({ timeout: 15_000 });
    await editor(a.page).click();
    await type(a.page, "still here");
    await saved(a.page);
  });
});
