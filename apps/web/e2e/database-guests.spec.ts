import { expect, test, type Page } from "@playwright/test";
import { addProperty, cell, cellsOf, grid, newDatabase, one, tableWithStatus, toggleLink } from "./databases.ts";
import { closeContexts, openSidebar } from "./helpers.ts";
import { ownerAndGuest, shareWithGus, sidebar, visit } from "./sharing.ts";

/**
 * Guests on shared databases (M3 PR 6b): a database shared with a guest reaches their device whole, through the
 * server's `guest_databases` stream, and opens as a table. Shared to edit, they add rows and change cells like a
 * member; shared to view, they can't. Stopping the share takes the database off their open app. A rollup of a database
 * the guest can't read counts none of its rows, which never reach them (M3 PR 6c, formula semantics section 12).
 */

test.afterEach(closeContexts);

/** The owner's database, "Tasks", with a row "First" and a Status select, shared with Gus at `level`. */
async function sharedTasks(owner: Page, level: "view" | "edit"): Promise<{ databaseId: string; rowId: string }> {
  const made = await tableWithStatus(owner);
  await owner.getByLabel("Page title").fill("Tasks");
  await owner.getByLabel("Page title").press("Enter");
  await expect(sidebar(owner).getByRole("link", { name: "Tasks" })).toBeVisible();
  await owner.getByRole("button", { name: "Share" }).click();
  const dialog = owner.getByRole("dialog", { name: "Share “Tasks”" });
  await dialog.getByLabel("Guest").selectOption({ label: "Gus" });
  await dialog.getByLabel("Access", { exact: true }).selectOption(level);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByLabel("Access for Gus")).toHaveValue(level);
  return made;
}
/** Gus opens "Tasks" from his sidebar, once it has arrived, and waits for its row. */
async function openTasks(gus: Page): Promise<void> {
  await (await openSidebar(gus)).getByRole("link", { name: "Tasks" }).click({ timeout: 30_000 });
  await expect(grid(gus).getByRole("rowheader")).toHaveText(/First/, { timeout: 30_000 });
}

test.describe("positive", () => {
  test("a guest with edit access adds a row and changes a cell; both reach the server and the owner", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    const { databaseId, rowId } = await sharedTasks(owner.page, "edit");
    await openTasks(gus.page);
    // A table, not a page: the guest has no text editor for a database.
    await expect(gus.page.getByRole("button", { name: "New", exact: true })).toHaveCount(0);

    await gus.page.getByRole("button", { name: "+ New row" }).click();
    await expect(grid(gus.page).getByRole("rowheader")).toHaveCount(2);
    await gus.page.keyboard.type("From Gus");
    await gus.page.keyboard.press("Enter");
    await grid(gus.page).getByRole("gridcell", { name: "Status, First" }).dblclick();
    await gus.page.getByLabel("Edit Status").fill("Doing");
    await gus.page.getByLabel("Edit Status").press("Enter");

    await expect
      .poll(async () => one<{ title: string; creator: string }>(`SELECT p.title, u.email AS creator FROM app.page p JOIN auth."user" u ON u.id = p.created_by WHERE p.parent_id = $1 AND p.kind = 'row' AND p.id <> $2`, [databaseId, rowId]), { timeout: 30_000 })
      .toEqual({ title: "From Gus", creator: gus.email });
    await expect.poll(async () => Object.values((await cellsOf(rowId)) ?? {}), { timeout: 30_000 }).toHaveLength(1);
    await expect(grid(owner.page).getByRole("rowheader")).toHaveCount(2, { timeout: 30_000 });
    await expect(grid(owner.page).getByRole("gridcell", { name: "Status, First" })).toHaveText("Doing", { timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("a guest with view access sees the table and a row's properties, and can change neither", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    await sharedTasks(owner.page, "view");
    await openTasks(gus.page);
    await expect(gus.page.getByRole("button", { name: "+ New row" })).toHaveCount(0);
    await expect(gus.page.getByRole("button", { name: "Add a property" })).toHaveCount(0);
    await grid(gus.page).getByRole("rowheader").hover();
    await grid(gus.page).getByRole("button", { name: "Open First" }).click();
    await expect(gus.page.getByLabel("Page title")).toHaveValue("First");
    await expect(gus.page.getByRole("navigation", { name: "Where this page is" }).getByRole("link", { name: "Tasks" })).toBeVisible();
    await expect(gus.page.getByRole("button", { name: "Status: change" })).toHaveCount(0);
  });
});

/** Names the open database, so its share dialog can be found by title. */
async function titled(page: Page, title: string): Promise<void> {
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
  await expect(sidebar(page).getByRole("link", { name: title })).toBeVisible();
}
async function share(owner: Page, title: string, level: "view" | "edit"): Promise<void> {
  await owner.getByRole("button", { name: "Share" }).click();
  const dialog = owner.getByRole("dialog", { name: `Share “${title}”` });
  await dialog.getByLabel("Guest").selectOption({ label: "Gus" });
  await dialog.getByLabel("Access", { exact: true }).selectOption(level);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByLabel("Access for Gus")).toHaveValue(level);
  await dialog.getByLabel("Access for Gus").press("Escape");
}

test.describe("edge cases", () => {
  test("a rollup of a database the guest can't read counts none of its rows, until that database is shared too", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    const projects = await newDatabase(owner.page, ["Apollo"]);
    await titled(owner.page, "Projects");
    const tasks = await newDatabase(owner.page, ["Design", "Build"]);
    await titled(owner.page, "Tasks");
    await addProperty(owner.page, "Project", async (panel) => {
      await panel.getByLabel("Type").selectOption("relation");
      await panel.getByLabel("Links to").selectOption(projects);
      await panel.getByLabel("Its name there").fill("Tasks");
    });
    await toggleLink(owner.page, "Project", "Design", "Apollo");
    await toggleLink(owner.page, "Project", "Build", "Apollo");
    await visit(owner.page, `/p/${projects}`);
    await addProperty(owner.page, "Task count", async (panel) => {
      await panel.getByLabel("Type").selectOption("rollup");
      await panel.getByLabel("Read").selectOption({ label: "Name" });
      await panel.getByLabel("Then").selectOption("count");
    });
    await expect(cell(owner.page, "Task count", "Apollo")).toHaveText("2", { timeout: 30_000 });
    // The server's graph status of the rollup, which the guest's evaluator needs.
    await expect.poll(async () => (await one<{ state: string }>("SELECT state FROM app.formula_graph_status WHERE database_id = $1", [projects]))?.state, { timeout: 30_000 }).toBe("ok");
    await share(owner.page, "Projects", "view");

    await (await openSidebar(gus.page)).getByRole("link", { name: "Projects" }).click({ timeout: 30_000 });
    await expect(grid(gus.page).getByRole("rowheader")).toHaveText(/Apollo/, { timeout: 30_000 });
    // Tasks' rows and links never reached Gus: no count of them, no titles, and nothing to say they exist.
    await expect(cell(gus.page, "Task count", "Apollo")).toHaveText("0", { timeout: 30_000 });
    await expect(cell(gus.page, "Tasks", "Apollo")).toHaveText("");
    await expect(gus.page.getByText("Design")).toHaveCount(0);

    await visit(owner.page, `/p/${tasks}`);
    await share(owner.page, "Tasks", "view");
    await expect(cell(gus.page, "Task count", "Apollo")).toHaveText("2", { timeout: 30_000 });
    await expect(cell(gus.page, "Tasks", "Apollo")).toHaveText(/^(DesignBuild|BuildDesign)$/);
  });

  test("stopping the share takes the database and its rows off the guest's open app", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    // A page shared too, which stays.
    const plan = await shareWithGus(owner.page, "view");
    await plan.getByLabel("Access for Gus").press("Escape");
    const { databaseId } = await sharedTasks(owner.page, "edit");
    await openTasks(gus.page);
    await owner.page.getByRole("dialog", { name: "Share “Tasks”" }).getByRole("button", { name: "Stop sharing with Gus" }).click();
    await expect(sidebar(gus.page).getByRole("link", { name: "Tasks" })).toHaveCount(0, { timeout: 30_000 });
    await expect(gus.page.getByText("This page isn't in the workspace. It may be in the trash, or deleted for good.")).toBeVisible({ timeout: 30_000 });
    // Its rows went with it: opening the database again by its address finds nothing on the device.
    await visit(gus.page, `/p/${databaseId}`);
    await expect(grid(gus.page)).toHaveCount(0);
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toBeVisible();
  });
});
