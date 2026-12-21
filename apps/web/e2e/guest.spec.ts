import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, networkSwitch, saved, type, openSidebar } from "./helpers.ts";
import { ownerAndGuest, pageIdOf, query, shareWithGus, sidebar, titledPage, visit } from "./sharing.ts";

/**
 * A guest's own view (M2 PR 11d): the pages shared with them and the pages under those, from their own `guest_page`
 * rows. On a page shared to edit they rename, add pages inside, move and trash, written to those rows and turned into
 * page changes by apps/server; on a page shared to view, nothing. What the server refuses is listed under "Couldn't save".
 */

const pageRow = (id: string) =>
  query<{ title: string; parent: string | null; trashed: boolean; creator: string | null }>(
    `SELECT p.title, p.parent_id AS parent, p.trashed_at IS NOT NULL AS trashed, u.email AS creator FROM app.page p LEFT JOIN auth."user" u ON u.id = p.created_by WHERE p.id = $1`,
    [id],
  );
/** Adds a page inside `parent` from the sidebar, titles it, and returns its id. */
async function pageInside(page: Page, parent: string, title: string): Promise<string> {
  const before = page.url();
  // The add button shows on hovering its row.
  await (await openSidebar(page)).getByRole("link", { name: parent, exact: true }).hover();
  await (await openSidebar(page)).getByRole("button", { name: `New page inside ${parent}` }).click();
  await page.waitForURL((u) => u.href !== before);
  await expect(page.getByLabel("Page title")).toHaveValue("");
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
  await expect(sidebar(page).getByRole("link", { name: title })).toBeVisible();
  return pageIdOf(page);
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a guest with edit access adds a page inside the shared one, writes in it, and renames the shared page; the owner sees both", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await (await shareWithGus(owner.page, "edit")).getByRole("button", { name: "Done" }).click();
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(gus.page.getByLabel("Page title")).toHaveValue("Plan");
    // Only what is shared: no top level, no Private section.
    await expect(sidebar(gus.page).getByRole("region", { name: "Shared with you" })).toBeVisible();
    await expect(sidebar(gus.page).getByRole("button", { name: "+ New page" })).toHaveCount(0);
    await expect(sidebar(gus.page).getByRole("region", { name: "Private" })).toHaveCount(0);

    const notesId = await pageInside(gus.page, "Plan", "Notes");
    await expect.poll(() => pageRow(notesId), { timeout: 30_000 }).toEqual([{ title: "Notes", parent: planId, trashed: false, creator: gus.email }]);
    // Its text opens once the server has it.
    await expect(editor(gus.page)).toBeVisible({ timeout: 30_000 });
    await editor(gus.page).click();
    await type(gus.page, "Agenda from Gus");
    await saved(gus.page);

    await visit(gus.page, `/p/${planId}`);
    await gus.page.getByLabel("Page title").fill("Plan, with Gus");
    await gus.page.getByLabel("Page title").press("Enter");
    await expect.poll(async () => (await pageRow(planId))[0]?.title, { timeout: 30_000 }).toBe("Plan, with Gus");
    await expect(sidebar(owner.page).getByRole("link", { name: "Plan, with Gus" })).toBeVisible({ timeout: 30_000 });
    await (await openSidebar(owner.page)).getByRole("link", { name: "Notes" }).click({ timeout: 30_000 });
    await expect(editor(owner.page)).toContainText("Agenda from Gus", { timeout: 30_000 });
  });

  test("a guest moves a page into another inside the shared page, and trashes and restores it", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await shareWithGus(owner.page, "edit");
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    const aId = await pageInside(gus.page, "Plan", "Step A");
    await visit(gus.page, `/p/${planId}`);
    const bId = await pageInside(gus.page, "Plan", "Step B");
    await expect.poll(async () => (await pageRow(bId)).length, { timeout: 30_000 }).toBe(1);

    await gus.page.getByRole("button", { name: "Move", exact: true }).click();
    const dialog = gus.page.getByRole("dialog", { name: "Move “Step B”" });
    // Only inside pages Gus can edit: no top of the workspace, no Private.
    await expect(dialog.getByLabel("Move to").locator("option")).toHaveCount(2);
    await dialog.getByLabel("Move to").selectOption(`workspace:${aId}`);
    await dialog.getByRole("button", { name: "Move" }).click();
    await expect.poll(async () => (await pageRow(bId))[0]?.parent, { timeout: 30_000 }).toBe(aId);

    await gus.page.getByRole("button", { name: "Move to trash" }).click();
    await expect.poll(async () => (await pageRow(bId))[0]?.trashed, { timeout: 30_000 }).toBe(true);
    await (await openSidebar(gus.page)).getByRole("button", { name: "Trash" }).click();
    await gus.page.getByRole("list", { name: "Trash" }).getByRole("button", { name: "Restore" }).click();
    await expect.poll(async () => (await pageRow(bId))[0]?.trashed, { timeout: 30_000 }).toBe(false);
    await expect(sidebar(owner.page).getByRole("link", { name: "Step B" })).toBeVisible({ timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("a guest with view access can't change the page, add inside it, or see the workspace's other pages", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await titledPage(owner.page, "Secret");
    await visit(owner.page, `/p/${planId}`);
    await shareWithGus(owner.page, "view");
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(gus.page.getByLabel("Page title")).toHaveValue("Plan");
    await expect(gus.page.getByLabel("Page title")).toHaveAttribute("readonly", "");
    await expect(gus.page.getByRole("button", { name: "Move", exact: true })).toHaveCount(0);
    await expect(gus.page.getByRole("button", { name: "Move to trash" })).toHaveCount(0);
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).hover();
    await expect(sidebar(gus.page).getByRole("button", { name: "New page inside Plan" })).toHaveCount(0);
    await expect(sidebar(gus.page).getByRole("link", { name: "Secret" })).toHaveCount(0);
  });

  test("a guest's rename made offline, after the owner lowers their access to view, is listed under \"Couldn't save\"", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    const dialog = await shareWithGus(owner.page, "edit");
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(gus.page.getByLabel("Page title")).not.toHaveAttribute("readonly", "");
    const gusNetwork = await networkSwitch(gus.context);
    await gusNetwork.off();
    await gus.page.getByLabel("Page title").fill("Gus's plan");
    await gus.page.getByLabel("Page title").press("Enter");
    await dialog.getByLabel("Access for Gus").selectOption("view");
    await expect.poll(async () => (await query<{ level: string }>("SELECT level FROM app.page_share WHERE page_id = $1", [planId]))[0]?.level, { timeout: 30_000 }).toBe("view");
    await gusNetwork.on();
    const list = gus.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("Renaming “Plan” to “Gus's plan”", { timeout: 30_000 });
    await expect(list).toContainText("You can't make this change.");
    expect((await pageRow(planId))[0]?.title).toBe("Plan");
    await expect(gus.page.getByLabel("Page title")).toHaveValue("Plan", { timeout: 30_000 });
  });
});

test.describe("edge cases", () => {
  test("a page a guest adds offline reaches the server and the owner once they reconnect", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await shareWithGus(owner.page, "edit");
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(gus.page.getByLabel("Page title")).not.toHaveAttribute("readonly", "");
    const gusNetwork = await networkSwitch(gus.context);
    await gusNetwork.off();
    const draftId = await pageInside(gus.page, "Plan", "Draft ✍️");
    await expect(gus.page.getByText("Saving the new page.", { exact: false })).toBeVisible();
    expect(await pageRow(draftId)).toEqual([]);
    await gusNetwork.on();
    await expect.poll(() => pageRow(draftId), { timeout: 30_000 }).toEqual([{ title: "Draft ✍️", parent: planId, trashed: false, creator: gus.email }]);
    await expect(sidebar(owner.page).getByRole("link", { name: "Draft ✍️" })).toBeVisible({ timeout: 30_000 });
    await expect(editor(gus.page)).toBeVisible({ timeout: 30_000 });
  });
});
