import { expect, test, type Page } from "@playwright/test";
import { grid, one, pageIdOf, waitForRow } from "./databases.ts";
import { closeContexts, newWorkspace, signIn } from "./helpers.ts";

/**
 * Relations and rollups on the whole stack (M3 PR 5): a two-way relation made on one database shows its links on
 * both, since the server writes each link's mirror (decision 0047), and a rollup over it counts them for another
 * member too. Unlinking removes the mirror with the link.
 */

test.afterEach(closeContexts);

/** Makes a database with rows named `titles`, and returns its id; in Private with `private`. */
async function newDatabase(page: Page, titles: string[], where: "workspace" | "private" = "workspace"): Promise<string> {
  const before = page.url();
  await page.getByRole("button", { name: where === "private" ? "New private database" : "+ New database" }).click();
  // A new database's own address: the page may already be on another database's.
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
async function addProperty(page: Page, name: string, fill: (panel: ReturnType<Page["getByRole"]>) => Promise<void>): Promise<void> {
  await page.getByRole("button", { name: "Add a property" }).click();
  const panel = page.getByRole("dialog", { name: "New property" });
  await panel.getByLabel("Name").fill(name);
  await fill(panel);
  await panel.getByRole("button", { name: "Add property" }).click();
  const settings = page.getByRole("dialog", { name: `Property ${name}` });
  await settings.getByRole("button", { name: "Close" }).click();
}
const cell = (page: Page, property: string, row: string) => grid(page).getByRole("gridcell", { name: `${property}, ${row}` });
/** Ticks or unticks `target` in a relation cell's picker. */
async function toggleLink(page: Page, property: string, row: string, target: string): Promise<void> {
  await cell(page, property, row).dblclick();
  const picker = page.getByRole("dialog", { name: `${property} of ${row}` });
  await picker.getByLabel(target).click();
  await picker.getByRole("button", { name: "Done" }).click();
}
const edges = async (databaseIds: string[]) => (await one<{ n: number }>("SELECT count(*)::int AS n FROM app.relation_edge WHERE database_id = ANY($1)", [databaseIds]))?.n;

test.describe("positive", () => {
  test("a two-way relation's links show on both databases, and a rollup counts them for another member", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const projects = await newDatabase(a.page, ["Apollo"]);
    const tasks = await newDatabase(a.page, ["Design", "Build"]);
    // From Tasks, a relation to Projects, shown there as "Tasks".
    await addProperty(a.page, "Project", async (panel) => {
      await panel.getByLabel("Type").selectOption("relation");
      await expect(panel.getByLabel("Links to")).toHaveValue(projects);
      await panel.getByLabel("Its name there").fill("Tasks");
    });
    await toggleLink(a.page, "Project", "Design", "Apollo");
    await toggleLink(a.page, "Project", "Build", "Apollo");
    await expect(cell(a.page, "Project", "Build")).toHaveText("Apollo");
    // Each link and its mirror, written by the server.
    await expect.poll(() => edges([projects, tasks]), { timeout: 30_000 }).toBe(4);

    await a.page.goto(`/p/${encodeURIComponent(projects)}`);
    // The mirror side lists links in its edges' order, and mirror ids are hashes: either order.
    await expect(cell(a.page, "Tasks", "Apollo")).toHaveText(/^(DesignBuild|BuildDesign)$/, { timeout: 30_000 });
    await addProperty(a.page, "Task count", async (panel) => {
      await panel.getByLabel("Type").selectOption("rollup");
      await panel.getByLabel("Read").selectOption({ label: "Name" });
      await panel.getByLabel("Then").selectOption("count");
    });
    await expect(cell(a.page, "Task count", "Apollo")).toHaveText("2");

    await b.page.goto(`/p/${encodeURIComponent(projects)}`);
    await expect(cell(b.page, "Task count", "Apollo")).toHaveText("2", { timeout: 30_000 });
    await expect(cell(b.page, "Tasks", "Apollo")).toHaveText(/^(DesignBuild|BuildDesign)$/);

    // Unlinking from the other side removes the link and its mirror.
    await toggleLink(a.page, "Tasks", "Apollo", "Build");
    await expect.poll(() => edges([projects, tasks]), { timeout: 30_000 }).toBe(2);
    await expect(cell(b.page, "Task count", "Apollo")).toHaveText("1", { timeout: 30_000 });
    await expect(a.page.getByRole("region", { name: "Couldn't save" })).toHaveCount(0);
  });
});

test.describe("negative", () => {
  test("a relation can't link to a database in another section: Private databases aren't offered", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const mine = await newDatabase(a.page, ["Diary"], "private");
    const shared = await newDatabase(a.page, ["Apollo"]);
    await a.page.getByRole("button", { name: "Add a property" }).click();
    const panel = a.page.getByRole("dialog", { name: "New property" });
    await panel.getByLabel("Type").selectOption("relation");
    const options = panel.getByLabel("Links to").locator("option");
    await expect(options).toHaveCount(1);
    await expect(panel.getByLabel("Links to")).toHaveValue(shared);
    expect(await options.evaluateAll((list) => list.map((o) => (o as HTMLOptionElement).value))).not.toContain(mine);
  });
});

test.describe("edge cases", () => {
  test("a two-way relation from a database to itself shows each link from both rows", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const id = await newDatabase(a.page, ["Apollo", "Gemini"]);
    await addProperty(a.page, "Blocks", async (panel) => {
      await panel.getByLabel("Type").selectOption("relation");
      await expect(panel.getByLabel("Links to")).toHaveValue(id);
      await panel.getByLabel("Its name there").fill("Blocked by");
    });
    await toggleLink(a.page, "Blocks", "Apollo", "Gemini");
    await expect(cell(a.page, "Blocked by", "Gemini")).toHaveText("Apollo", { timeout: 30_000 });
    await expect(cell(a.page, "Blocked by", "Apollo")).toHaveText("");
    await expect.poll(() => edges([id]), { timeout: 30_000 }).toBe(2);
  });
});
