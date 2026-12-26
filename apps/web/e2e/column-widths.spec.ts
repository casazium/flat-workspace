import { expect, test, type Page } from "@playwright/test";
import { cell, grid, newDatabase, addProperty, one, pageIdOf, sidebar } from "./databases.ts";
import { closeContexts, networkSwitch, newWorkspace, openSidebar, phone, signIn } from "./helpers.ts";

/**
 * Widening a database's columns on the whole stack (decision 0161): by dragging, by two quick presses, from the column's
 * menu, on another person's device, and scrolling a table of many wide columns to its end.
 */
const LONG = "Call the landlord about the lease before Friday the ninth";
const heading = (page: Page, name: string) => grid(page).getByRole("columnheader", { name, exact: true });
const widthOf = async (page: Page, name: string) => (await heading(page, name).boundingBox())!.width;
const stored = async (databaseId: string) => (await one<{ w: Record<string, number> | null }>("SELECT view->'columnWidths' AS w FROM app.database_view WHERE database_id = $1", [databaseId]))?.w ?? null;
/** A database with one row, First, and its Notes. */
async function notes(page: Page): Promise<string> {
  const id = await newDatabase(page, ["First"]);
  await addProperty(page, "Notes", async () => {});
  await cell(page, "Notes", "First").dblclick();
  await page.getByLabel("Edit Notes").fill(LONG);
  await page.getByLabel("Edit Notes").press("Enter");
  await expect(cell(page, "Notes", "First")).toHaveText(LONG);
  return id;
}
/** The point on a column's right edge. */
const edgeOf = async (page: Page, name: string) => {
  const box = (await heading(page, name).boundingBox())!;
  return { x: box.x + box.width - 4, y: box.y + box.height / 2 };
};
const cut = (page: Page) => cell(page, "Notes", "First").evaluate((el) => el.scrollWidth > el.clientWidth);

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a column dragged wider is saved, and as wide for someone else", async ({ browser }) => {
    test.skip(phone(), "a finger uses the column's menu, tested below");
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    const id = await notes(page);
    const before = await widthOf(page, "Notes");
    expect(await cut(page)).toBe(true);
    // The pointer is still on it from the edit: off, and back.
    await page.mouse.move(2, 2);
    await cell(page, "Notes", "First").hover();
    await expect(cell(page, "Notes", "First")).toHaveAttribute("title", LONG);
    const from = await edgeOf(page, "Notes");
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 150, from.y + 40, { steps: 8 });
    expect(await widthOf(page, "Notes")).toBeCloseTo(before + 150, 0);
    await page.mouse.up();
    await expect.poll(async () => Object.values((await stored(id)) ?? {})).toEqual([before + 150]);
    // Nothing was chosen or opened by it.
    expect(await page.evaluate(() => String(getSelection()))).toBe("");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const other = await signIn(browser, invite, "Lin");
    await sidebar(other.page).locator(`a[href="/p/${id}"]`).click();
    await grid(other.page).waitFor();
    await expect.poll(() => widthOf(other.page, "Notes")).toBeCloseTo(before + 150, 0);
    // And what Lin sets reaches Ada's open table.
    const names = await edgeOf(other.page, "Name");
    await other.page.mouse.move(names.x, names.y);
    await other.page.mouse.down();
    await other.page.mouse.move(names.x + 60, names.y, { steps: 5 });
    await other.page.mouse.up();
    await expect.poll(() => widthOf(page, "Name")).toBeCloseTo(280 + 60, 0);
    expect(await widthOf(page, "Notes")).toBeCloseTo(before + 150, 0);
  });

  test("a line shows under every row, over the whole table", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await newDatabase(page, ["First", "Second", "Third"]);
    // What is drawn in each row's lowest pixel, under its title: the row's own line, not the next row's cell over it.
    const lines = await grid(page).locator(".grid-row").evaluateAll((rows) =>
      rows.map((row) => {
        const [box, title] = [row.getBoundingClientRect(), row.querySelector(".title-cell")!.getBoundingClientRect()];
        const drawn = document.elementFromPoint(title.x + title.width / 2, box.bottom - 0.5);
        return { height: box.height, line: drawn === row, width: getComputedStyle(row).borderBottomWidth };
      }),
    );
    expect(lines).toEqual(Array.from({ length: 3 }, () => ({ height: 34, line: true, width: "1px" })));
  });

  test("two quick presses on a column's edge show its longest value whole", async ({ browser }) => {
    test.skip(phone(), "a finger uses the column's menu, tested below");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    const id = await notes(page);
    const at = await edgeOf(page, "Notes");
    await page.mouse.dblclick(at.x, at.y);
    await expect.poll(() => cut(page)).toBe(false);
    // Whole, and not much wider than it needs.
    const words = await cell(page, "Notes", "First").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().width;
    });
    expect((await widthOf(page, "Notes")) - words).toBeLessThan(30);
    await expect.poll(() => stored(id)).not.toBeNull();
  });

  test("the column's menu fits it, widens it and puts it back, by finger too", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    const id = await notes(page);
    const before = await widthOf(page, "Notes");
    await heading(page, "Notes").getByRole("button", { name: "Notes" }).click();
    const menu = page.getByRole("dialog", { name: "Property Notes" });
    await menu.getByRole("button", { name: "Fit to values" }).click();
    await expect.poll(async () => Object.values((await stored(id)) ?? {})[0] ?? 0).toBeGreaterThan(before);
    await menu.getByRole("button", { name: "Reset" }).click();
    await expect.poll(() => stored(id)).toBeNull();
    // On a phone, no wider than fits beside the names.
    const most = phone() ? (await grid(page).evaluate((el) => el.clientWidth)) - 150 : 800;
    await menu.getByRole("button", { name: "Wider" }).click();
    const wider = Math.min(before + 20, most);
    await expect.poll(async () => Object.values((await stored(id)) ?? {})).toEqual([wider]);
    await menu.getByRole("button", { name: "Close" }).click();
    expect(await widthOf(page, "Notes")).toBeCloseTo(wider, 0);
  });
});

test.describe("negative", () => {
  test("Escape puts a column back while it's dragged, and an open cell keeps its words", async ({ browser }) => {
    test.skip(phone(), "a finger uses the column's menu, tested above");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    const id = await notes(page);
    const before = await widthOf(page, "Notes");
    await cell(page, "Notes", "First").click();
    await page.getByLabel("Edit Notes").fill("half a thought");
    const from = await edgeOf(page, "Notes");
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 90, from.y, { steps: 5 });
    expect(await widthOf(page, "Notes")).toBeCloseTo(before + 90, 0);
    await page.keyboard.press("Escape");
    await expect.poll(() => widthOf(page, "Notes")).toBeCloseTo(before, 0);
    await page.mouse.up();
    await expect(page.getByLabel("Edit Notes")).toHaveValue("half a thought");
    await expect(page.getByLabel("Edit Notes")).toBeFocused();
    await page.getByLabel("Edit Notes").press("Enter");
    await expect(cell(page, "Notes", "First")).toHaveText("half a thought");
    expect(await stored(id)).toBeNull();
  });
});

test.describe("edge cases", () => {
  test("a table of wide columns scrolls to its last one, with its heading over it and the + after it", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await newDatabase(page, ["First"]);
    for (const name of ["One", "Two", "Three", "Four", "Five"]) await addProperty(page, name, async () => {});
    await heading(page, "One").getByRole("button", { name: "One" }).click();
    const menu = page.getByRole("dialog", { name: "Property One" });
    await menu.getByRole("button", { name: "Wider" }).click();
    await menu.getByRole("button", { name: "Close" }).click();
    await grid(page).evaluate((el) => (el.scrollLeft = el.scrollWidth));
    await expect(heading(page, "Five")).toBeInViewport();
    await expect(page.getByRole("button", { name: "Add a property" })).toBeInViewport();
    const [head, under] = [(await heading(page, "Five").boundingBox())!, (await cell(page, "Five", "First").boundingBox())!];
    expect(Math.abs(head.x - under.x)).toBeLessThan(1);
    expect(Math.abs(head.width - under.width)).toBeLessThan(1);
    // Nothing makes the page itself scroll sideways.
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    if (phone()) await openSidebar(page);
    expect(pageIdOf(page)).not.toBe("");
  });

  test("the last column narrows by what the mouse moved, from the table's far end", async ({ browser }) => {
    test.skip(phone(), "a finger uses the column's menu");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    const id = await newDatabase(page, ["First"]);
    for (const name of ["One", "Two", "Three", "Four", "Five", "Six", "Seven"]) await addProperty(page, name, async () => {});
    await grid(page).evaluate((el) => (el.scrollLeft = el.scrollWidth));
    const left = () => grid(page).evaluate((el) => el.scrollLeft);
    expect(await left()).toBeGreaterThan(60);
    const before = await widthOf(page, "Seven");
    const from = await edgeOf(page, "Seven");
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x - 40, from.y, { steps: 20 });
    expect(await widthOf(page, "Seven")).toBeCloseTo(before - 40, 0);
    await page.mouse.up();
    await expect.poll(async () => Object.values((await stored(id)) ?? {})).toEqual([before - 40]);
    // Pulled to the table's right side and held, it goes on growing as the table scrolls.
    await grid(page).evaluate((el) => (el.scrollLeft = el.scrollWidth));
    const again = await edgeOf(page, "Seven");
    const side = await grid(page).evaluate((el) => el.getBoundingClientRect().right);
    await page.mouse.move(again.x, again.y);
    await page.mouse.down();
    await page.mouse.move(side - 5, again.y, { steps: 5 });
    await expect.poll(() => widthOf(page, "Seven")).toBeGreaterThan(before + 150);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(() => widthOf(page, "Seven")).toBeCloseTo(before - 40, 0);
  });

  test("a column widened offline and a sort someone else adds meanwhile both stay", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const id = await notes(a.page);
    const b = await signIn(browser, invite, "Lin");
    if (phone()) await openSidebar(b.page);
    await sidebar(b.page).locator(`a[href="/p/${id}"]`).click();
    await grid(b.page).waitFor();
    const network = await networkSwitch(a.context);
    await network.off();
    await heading(a.page, "Notes").getByRole("button", { name: "Notes" }).click();
    const menu = a.page.getByRole("dialog", { name: "Property Notes" });
    await menu.getByRole("button", { name: "Narrower" }).click();
    await menu.getByRole("button", { name: "Close" }).click();
    await b.page.getByRole("button", { name: "Sort", exact: true }).click();
    await b.page.getByRole("button", { name: "+ Add a sort" }).click();
    const sorts = async () => (await one<{ s: unknown[] }>("SELECT view->'sorts' AS s FROM app.database_view WHERE database_id = $1", [id]))!.s;
    await expect.poll(async () => (await sorts()).length).toBe(1);
    expect(await stored(id)).toBeNull();
    await network.on();
    await expect.poll(async () => Object.values((await stored(id)) ?? {}).length, { timeout: 30_000 }).toBe(1);
    expect(await sorts()).toHaveLength(1);
    await expect(a.page.getByRole("button", { name: "Sort (1)" })).toBeVisible();
  });
});
