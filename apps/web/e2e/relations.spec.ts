import { expect, test, type Page } from "@playwright/test";
import { addProperty, cell, grid, newDatabase, one, toggleLink } from "./databases.ts";
import { closeContexts, needsAnotherLoad, newWorkspace, signIn } from "./helpers.ts";

/**
 * Relations and rollups on the whole stack (M3 PR 5): a two-way relation made on one database shows its links on
 * both, since the server writes each link's mirror (decision 0047), and a rollup over it counts them for another
 * member too. Unlinking removes the mirror with the link.
 */

test.afterEach(closeContexts);

const edges = async (databaseIds: string[]) => (await one<{ n: number }>("SELECT count(*)::int AS n FROM app.relation_edge WHERE database_id = ANY($1)", [databaseIds]))?.n;

test.describe("positive", () => {
  test("a two-way relation's links show on both databases, and a rollup counts them for another member", async ({ browser }) => {
    // Both members load the database a second time; on CI's Linux WebKit, Grace's second load has stalled for over 30 s.
    needsAnotherLoad();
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
