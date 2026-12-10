import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, networkSwitch, newWorkspace, signIn } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * Databases on the whole stack (M3 PR 3): a table made in the sidebar, its rows and cells reaching apps/server and
 * another member, edits made offline arriving when the network returns, and a cell the server refuses listed under
 * "Couldn't save" with its reason.
 */

async function one<T>(text: string, values: unknown[]): Promise<T | undefined> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows[0] as T | undefined;
  } finally {
    await client.end();
  }
}

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
const grid = (page: Page) => page.getByRole("grid", { name: "Rows" });
const pageIdOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice("/p/".length));
const cellsOf = async (rowId: string) => (await one<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE id = $1", [rowId]))?.cells;

/** Makes a database with one row and a select named Status, and returns its id and the row's. */
async function tableWithStatus(page: Page): Promise<{ databaseId: string; rowId: string }> {
  await page.getByRole("button", { name: "+ New database" }).click();
  await page.waitForURL(/\/p\//);
  const databaseId = pageIdOf(page);
  await grid(page).waitFor();
  await page.getByRole("button", { name: "+ New row" }).click();
  await expect(grid(page).getByRole("rowheader")).toHaveCount(1);
  await page.keyboard.type("First");
  await page.keyboard.press("Enter");
  await expect(grid(page).getByRole("rowheader")).toHaveText(/First/);
  await page.getByRole("button", { name: "Add a property" }).click();
  const menu = page.getByRole("dialog", { name: /^Property / });
  await menu.getByLabel("Name").fill("Status");
  await menu.getByRole("button", { name: "Save name" }).click();
  await page.getByRole("button", { name: "Status", exact: true }).click();
  const status = page.getByRole("dialog", { name: "Property Status" });
  await status.getByLabel("Type").selectOption("select");
  await expect(status.getByRole("region", { name: "Options" })).toBeVisible();
  await status.getByRole("button", { name: "Close" }).click();
  const rowId = (await waitForRow(databaseId)).id;
  return { databaseId, rowId };
}
async function waitForRow(databaseId: string): Promise<{ id: string }> {
  let found: { id: string } | undefined;
  await expect.poll(async () => (found = await one<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1 AND kind = 'row'", [databaseId])), { timeout: 30_000 }).toBeTruthy();
  return found!;
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a table made in the sidebar reaches the server and another member, cells and new options included", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const { databaseId, rowId } = await tableWithStatus(a.page);
    await grid(a.page).getByRole("gridcell", { name: "Status, First" }).dblclick();
    await a.page.getByLabel("Edit Status").fill("Doing");
    await a.page.getByLabel("Edit Status").press("Enter");
    await expect(grid(a.page).getByRole("gridcell", { name: "Status, First" })).toHaveText("Doing");
    // On the server: the row's page, its cell holding the new option's id, and the option on the property.
    await expect.poll(async () => Object.values((await cellsOf(rowId)) ?? {}), { timeout: 30_000 }).toHaveLength(1);
    const status = await one<{ property: { options: Array<{ id: string; name: string }> } }>("SELECT property FROM app.database_property WHERE database_id = $1", [databaseId]);
    expect(Object.values((await cellsOf(rowId))!)).toEqual([status!.property.options.find((o) => o.name === "Doing")!.id]);
    // The other member sees the database, not its rows, in the sidebar, and the same cell in the table.
    await expect(sidebar(b.page).getByRole("link", { name: /Untitled/ })).toBeVisible({ timeout: 30_000 });
    await expect(sidebar(b.page).getByRole("link")).toHaveCount(1);
    await sidebar(b.page).getByRole("link", { name: /Untitled/ }).click();
    await expect(grid(b.page).getByRole("gridcell", { name: "Status, First" })).toHaveText("Doing", { timeout: 30_000 });
    // Opening the row shows its properties above its page.
    await grid(b.page).getByRole("rowheader").hover();
    await grid(b.page).getByRole("button", { name: "Open First" }).click();
    await expect(b.page.getByLabel("Page title")).toHaveValue("First");
    await expect(b.page.getByRole("button", { name: "Status: change" })).toHaveText("Doing");
  });
});

test.describe("negative", () => {
  test("a cell edit the server refuses is listed under \"Couldn't save\" with its reason", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const network = await networkSwitch(a.context);
    const { rowId } = await tableWithStatus(a.page);
    await expect.poll(async () => (await cellsOf(rowId)) !== undefined, { timeout: 30_000 }).toBe(true);
    await network.off();
    await grid(a.page).getByRole("gridcell", { name: "Status, First" }).dblclick();
    await a.page.getByLabel("Edit Status").fill("Lost");
    await a.page.getByLabel("Edit Status").press("Enter");
    // Meanwhile the row is deleted on the server, so the edit has nothing to change.
    await one("DELETE FROM app.page WHERE id = $1", [rowId]);
    await network.on();
    const list = a.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("The database or row isn't here any more.", { timeout: 30_000 });
    // The server's state took the row off the device, so the change is named by what it was.
    await expect(list).toContainText("Editing a row");
    await expect(grid(a.page).getByRole("rowheader")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("rows and cells made offline reach the server, in order, when the network returns", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const network = await networkSwitch(a.context);
    const { databaseId } = await tableWithStatus(a.page);
    await network.off();
    for (const [i, name] of ["Second", "Third"].entries()) {
      await a.page.getByRole("button", { name: "+ New row" }).click();
      await expect(grid(a.page).getByRole("rowheader")).toHaveCount(i + 2);
      await a.page.keyboard.type(name);
      await a.page.keyboard.press("Enter");
    }
    await grid(a.page).getByRole("gridcell", { name: "Status, Third" }).dblclick();
    await a.page.getByLabel("Edit Status").fill("Later");
    await a.page.getByLabel("Edit Status").press("Enter");
    await expect(grid(a.page).getByRole("rowheader")).toHaveText([/First/, /Second/, /Third/]);
    await network.on();
    await expect
      .poll(async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM app.page WHERE parent_id = $1 AND kind = 'row'", [databaseId]))?.n, { timeout: 30_000 })
      .toBe(3);
    // A row's title is uploaded after the row itself, so the row may be counted before it is named.
    let third = "";
    await expect
      .poll(async () => (third = (await one<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1 AND title = 'Third'", [databaseId]))?.id ?? ""), { timeout: 30_000 })
      .not.toBe("");
    await expect.poll(async () => Object.keys((await cellsOf(third)) ?? {}).length, { timeout: 30_000 }).toBe(1);
    await expect(a.page.getByRole("region", { name: "Couldn't save" })).toHaveCount(0);
  });
});
