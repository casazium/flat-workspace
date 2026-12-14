import { expect, test, type Page } from "@playwright/test";
import { grid, one, pageIdOf, waitForRow } from "./databases.ts";
import { closeContexts, newWorkspace, signIn, openSidebar } from "./helpers.ts";

/**
 * Formulas on the whole stack (M3 PR 5b): one made and edited in the editor is stored by id and computed for another
 * member; two members editing it at once keep the first edit to arrive, and the other is kept for its author, who can
 * use it or dismiss it (decision 0046's write contract).
 */

test.afterEach(closeContexts);

async function newDatabase(page: Page, titles: string[]): Promise<string> {
  const before = page.url();
  await (await openSidebar(page)).getByRole("button", { name: "+ New database" }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/p/") && url.href !== before);
  const id = pageIdOf(page);
  await grid(page).waitFor();
  for (const [i, title] of titles.entries()) {
    await page.getByRole("button", { name: "+ New row" }).click();
    await expect(grid(page).getByRole("rowheader")).toHaveCount(i + 1);
    await page.keyboard.type(title);
    await page.keyboard.press("Enter");
    await expect(grid(page).getByRole("rowheader").nth(i)).toHaveText(new RegExp(title));
  }
  await waitForRow(id);
  return id;
}
/** Adds a formula from the New property panel; its editor opens. */
async function addFormula(page: Page, name: string) {
  await page.getByRole("button", { name: "Add a property" }).click();
  const panel = page.getByRole("dialog", { name: "New property" });
  await panel.getByLabel("Name").fill(name);
  await panel.getByLabel("Type").selectOption("formula");
  await panel.getByRole("button", { name: "Add property" }).click();
  return page.getByRole("dialog", { name: `Formula ${name}` });
}
async function openEditor(page: Page, name: string) {
  await grid(page).getByRole("button", { name }).click();
  await page.getByRole("dialog", { name: `Property ${name}` }).getByRole("button", { name: "Edit formula" }).click();
  return page.getByRole("dialog", { name: `Formula ${name}` });
}
const cell = (page: Page, property: string, row: string) => grid(page).getByRole("gridcell", { name: `${property}, ${row}` });
const definition = (databaseId: string) => one<{ source: string; rev: number }>("SELECT source, rev FROM app.formula_definition WHERE database_id = $1", [databaseId]);
const conflicts = async (databaseId: string) =>
  (await one<{ n: number }>("SELECT count(*)::int AS n FROM app.property_conflicts c JOIN app.formula_definition d ON d.id = c.property_id WHERE d.database_id = $1", [databaseId]))?.n;

test.describe("positive", () => {
  test("a formula typed by name is stored by id and computed for another member", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const tasks = await newDatabase(a.page, ["Design", "Build"]);
    const editor = await addFormula(a.page, "Shout");
    await editor.getByLabel("Formula").fill('UPPER([Name]) & "!"');
    await expect(editor.getByRole("region", { name: "Preview" })).toContainText("DESIGN!");
    await editor.getByRole("button", { name: "Save formula" }).click();
    await expect(cell(a.page, "Shout", "Build")).toHaveText("BUILD!");
    await expect.poll(async () => (await definition(tasks))?.source, { timeout: 30_000 }).toMatch(/^UPPER\(\[#p_[A-Za-z0-9_-]+\]\) & "!"$/);

    await b.page.goto(`/p/${encodeURIComponent(tasks)}`);
    await expect(cell(b.page, "Shout", "Design")).toHaveText("DESIGN!", { timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("of two edits made at once, the second keeps theirs, and its author can use theirs afterwards", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const tasks = await newDatabase(a.page, ["Design"]);
    const made = await addFormula(a.page, "Size");
    await made.getByLabel("Formula").fill("LEN([Name])");
    await made.getByRole("button", { name: "Save formula" }).click();
    await expect.poll(async () => (await definition(tasks))?.rev, { timeout: 30_000 }).toBe(1);

    await b.page.goto(`/p/${encodeURIComponent(tasks)}`);
    await expect(cell(b.page, "Size", "Design")).toHaveText("6", { timeout: 30_000 });
    const hers = await openEditor(b.page, "Size");
    await hers.getByLabel("Formula").fill("LEN([Name]) * 10");
    // Ada's edit reaches the server first.
    const his = await openEditor(a.page, "Size");
    await his.getByLabel("Formula").fill("LEN([Name]) + 1");
    await his.getByRole("button", { name: "Save formula" }).click();
    await expect.poll(async () => (await definition(tasks))?.rev, { timeout: 30_000 }).toBe(2);
    await expect(hers.getByRole("status")).toContainText("Someone else changed this formula", { timeout: 30_000 });
    await hers.getByRole("button", { name: "Save formula" }).click();

    // Ada's stays, for both; Grace's is kept for her.
    await expect.poll(() => conflicts(tasks), { timeout: 30_000 }).toBe(1);
    expect((await definition(tasks))?.rev).toBe(2);
    await expect(cell(b.page, "Size", "Design")).toHaveText("7", { timeout: 30_000 });
    const notice = b.page.getByText("Your edit to a formula didn't save:");
    await expect(notice).toBeVisible({ timeout: 30_000 });
    await expect(a.page.getByText("Your edit to a formula didn't save:")).toHaveCount(0);

    await notice.getByRole("button", { name: "Size" }).click();
    const again = b.page.getByRole("dialog", { name: "Formula Size" });
    await again.getByRole("button", { name: "Use mine" }).click();
    await expect(again.getByLabel("Formula")).toHaveValue("LEN([Name]) * 10");
    await again.getByRole("button", { name: "Save formula" }).click();
    await expect.poll(() => conflicts(tasks), { timeout: 30_000 }).toBe(0);
    await expect(cell(a.page, "Size", "Design")).toHaveText("60", { timeout: 30_000 });
    await expect(notice).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a lost edit dismissed leaves theirs, and a renamed property keeps its formula working", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const tasks = await newDatabase(a.page, ["Go"]);
    const made = await addFormula(a.page, "Twice");
    await made.getByLabel("Formula").fill("[Name] & [Name]");
    await made.getByRole("button", { name: "Save formula" }).click();
    await expect.poll(async () => (await definition(tasks))?.rev, { timeout: 30_000 }).toBe(1);

    await b.page.goto(`/p/${encodeURIComponent(tasks)}`);
    await expect(cell(b.page, "Twice", "Go")).toHaveText("GoGo", { timeout: 30_000 });
    const hers = await openEditor(b.page, "Twice");
    await hers.getByLabel("Formula").fill('"lost"');
    const his = await openEditor(a.page, "Twice");
    await his.getByLabel("Formula").fill('[Name] & "?"');
    await his.getByRole("button", { name: "Save formula" }).click();
    await expect(hers.getByRole("status")).toBeVisible({ timeout: 30_000 });
    await hers.getByRole("button", { name: "Save formula" }).click();
    await expect.poll(() => conflicts(tasks), { timeout: 30_000 }).toBe(1);

    await b.page.getByText("Your edit to a formula didn't save:").getByRole("button", { name: "Twice" }).click();
    await b.page.getByRole("dialog", { name: "Formula Twice" }).getByRole("button", { name: "Dismiss" }).click();
    await expect.poll(() => conflicts(tasks), { timeout: 30_000 }).toBe(0);
    await expect(cell(b.page, "Twice", "Go")).toHaveText("Go?");

    // The formula refers to the title by id: renaming the formula's own property changes nothing it computes.
    await grid(a.page).getByRole("button", { name: "Twice" }).click();
    const settings = a.page.getByRole("dialog", { name: "Property Twice" });
    await settings.getByLabel("Name").fill("Asked");
    await settings.getByLabel("Name").press("Enter");
    await expect(cell(b.page, "Asked", "Go")).toHaveText("Go?", { timeout: 30_000 });
    const reopened = await openEditor(a.page, "Asked");
    await expect(reopened.getByLabel("Formula")).toHaveValue('[Name] & "?"');
  });
});
