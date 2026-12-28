import { expect, test, type Page } from "@playwright/test";
import { addProperty, cell, grid, newDatabase, one, sidebar } from "./databases.ts";
import { closeContexts, networkSwitch, newWorkspace, openSidebar, phone, signIn } from "./helpers.ts";
import { ownerAndGuest } from "./sharing.ts";

/**
 * Totals under a table's columns on the whole stack (decision 0172): added from a column's settings and from the line,
 * on another person's device, through a filter and an edit, offline, and staying in sight clear of the last row.
 */
const stored = async (databaseId: string) => Object.values((await one<{ t: Record<string, string> | null }>("SELECT view->'columnTotals' AS t FROM app.database_view WHERE database_id = $1", [databaseId]))?.t ?? {}).sort();
const line = (page: Page) => grid(page).locator(".grid-totals");
const under = (page: Page, column: string) => line(page).getByRole("button", { name: new RegExp(`\\b${column}\\b`) });

/** A database of rows named First, Second and so on, with a Cost for each. */
async function costs(page: Page, values: number[]): Promise<string> {
  const names = ["First", "Second", "Third", "Fourth"].slice(0, values.length);
  const id = await newDatabase(page, names);
  await addProperty(page, "Cost", async (panel) => void (await panel.getByLabel("Type").selectOption("number")));
  for (const [i, value] of values.entries()) await write(page, names[i]!, value);
  return id;
}
async function write(page: Page, row: string, value: number) {
  await cell(page, "Cost", row).dblclick();
  await page.getByLabel("Edit Cost").fill(String(value));
  await page.getByLabel("Edit Cost").press("Enter");
  await expect(cell(page, "Cost", row)).toHaveText(value.toLocaleString("en-US"));
}
async function total(page: Page, column: string, kind: string) {
  await grid(page).getByRole("columnheader", { name: column, exact: true }).getByRole("button", { name: column }).click();
  const menu = page.getByRole("dialog", { name: `Property ${column}` });
  await menu.getByLabel("Total").selectOption({ label: kind });
  await menu.getByRole("button", { name: "Close" }).click();
}
async function openAs(page: Page, id: string) {
  if (phone()) await openSidebar(page);
  await sidebar(page).locator(`a[href="/p/${id}"]`).click();
  await grid(page).waitFor();
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a total added from a column's settings is there for someone else, and follows their edit", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    const id = await costs(page, [1200, 800.5]);
    await expect(line(page)).toHaveCount(0);
    await total(page, "Cost", "Sum");
    await expect(under(page, "Cost")).toHaveText("Sum 2,000.5");
    await expect.poll(() => stored(id)).toEqual(["sum"]);

    const other = await signIn(browser, invite, "Lin");
    await openAs(other.page, id);
    await expect(under(other.page, "Cost")).toHaveText("Sum 2,000.5");
    await write(other.page, "Second", 300);
    await expect(under(other.page, "Cost")).toHaveText("Sum 1,500");
    await expect(under(page, "Cost")).toHaveText("Sum 1,500");
  });

  test("the line's own menu adds one by mouse, finger and keyboard, and a filter says how many rows are left", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    const id = await costs(page, [10, 20, 60]);
    await total(page, "Cost", "Average");
    await expect(under(page, "Cost")).toHaveText("Average 30");
    await line(page).getByRole("button", { name: "Add a total to Name" }).click();
    await page.getByRole("menuitemradio", { name: "Number of rows" }).click();
    await expect(line(page).getByRole("button", { name: "3 rows" })).toBeVisible();
    // Enter opens a total's menu, with a cell of the table selected as well.
    await under(page, "Cost").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitemradio", { name: "Average" })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "Highest" }).press("Enter");
    await expect(under(page, "Cost")).toHaveText("Highest 60");
    await expect.poll(() => stored(id)).toEqual(["highest", "rows"]);
    await page.getByRole("button", { name: /^Filter/ }).click();
    await page.getByRole("button", { name: "+ Add a filter" }).click();
    await page.getByLabel("Filter 1 property").selectOption({ label: "Cost" });
    await page.getByLabel("Filter 1 condition").selectOption({ label: "<" });
    await expect(line(page).getByRole("button", { name: "3 rows" })).toBeVisible();
    await page.getByLabel("Filter 1 value").fill("50");
    await page.getByLabel("Filter 1 value").press("Enter");
    await expect(line(page).getByRole("button", { name: "2 of 3 rows" })).toBeVisible();
    await expect(under(page, "Cost")).toHaveText("Highest 20");
  });
});

test.describe("negative", () => {
  test("a guest who can only view chooses for themselves, and nobody else sees it", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    const id = await costs(owner.page, [5, 7]);
    await total(owner.page, "Cost", "Sum");
    await expect.poll(() => stored(id)).toEqual(["sum"]);
    await owner.page.getByRole("button", { name: "Share", exact: true }).click();
    const dialog = owner.page.getByRole("dialog", { name: /^Share / });
    await dialog.getByLabel("Guest").selectOption({ label: "Gus" });
    await dialog.getByLabel("Access", { exact: true }).selectOption("view");
    await dialog.getByRole("button", { name: "Share", exact: true }).click();
    await expect(dialog.getByLabel("Access for Gus")).toHaveValue("view");
    await dialog.getByRole("button", { name: "Done" }).click();

    await openAs(gus.page, id);
    await expect(under(gus.page, "Cost")).toHaveText("Sum 12", { timeout: 30_000 });
    await under(gus.page, "Cost").click();
    await gus.page.getByRole("menuitemradio", { name: "Highest" }).click();
    await expect(under(gus.page, "Cost")).toHaveText("Highest 7");
    // A change of the owner's after it arrives, so one of the guest's would have reached the owner by then.
    await write(owner.page, "First", 6);
    await write(owner.page, "Second", 9);
    await expect(under(gus.page, "Cost")).toHaveText("Highest 9");
    await expect(under(owner.page, "Cost")).toHaveText("Sum 15");
    expect(await stored(id)).toEqual(["sum"]);
  });
});

test.describe("edge cases", () => {
  test("the line stays in sight, with the last row clear above it and each figure under its column", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await page.setViewportSize({ width: page.viewportSize()!.width, height: 420 });
    await costs(page, [1, 2, 3, 4]);
    await total(page, "Cost", "Sum");
    await expect(under(page, "Cost")).toHaveText("Sum 10");
    await grid(page).evaluate((el) => (el.scrollTop = el.scrollHeight));
    const last = (await grid(page).getByRole("rowheader").last().boundingBox())!;
    const foot = (await line(page).boundingBox())!;
    const frame = (await grid(page).boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(foot.y + 1);
    expect(foot.y + foot.height).toBeLessThanOrEqual(frame.y + frame.height + 1);
    // It is what is drawn there, over the rows, and as wide as its column, wherever the table is scrolled to.
    for (const left of [0, 10_000]) {
      await grid(page).evaluate((el, x) => (el.scrollLeft = x), left);
      const [figure, value] = [(await under(page, "Cost").locator("..").boundingBox())!, (await cell(page, "Cost", "Fourth").boundingBox())!];
      expect(Math.abs(figure.x - value.x)).toBeLessThan(1);
      expect(Math.abs(figure.width - value.width)).toBeLessThan(1);
    }
    expect(await under(page, "Cost").evaluate((el) => { const b = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); })).toBe(true);
    expect(foot.height).toBeCloseTo(phone() ? 44 : 36, 0);
  });

  test("a total added offline and a column widened by someone else meanwhile both stay", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const id = await costs(a.page, [4, 5]);
    const b = await signIn(browser, invite, "Lin");
    await openAs(b.page, id);
    const network = await networkSwitch(a.context);
    await network.off();
    await total(a.page, "Cost", "Sum");
    await expect(under(a.page, "Cost")).toHaveText("Sum 9");
    await write(a.page, "First", 6);
    await expect(under(a.page, "Cost")).toHaveText("Sum 11");
    await grid(b.page).getByRole("columnheader", { name: "Cost", exact: true }).getByRole("button", { name: "Cost" }).click();
    await b.page.getByRole("dialog", { name: "Property Cost" }).getByRole("button", { name: "Narrower" }).click();
    const widths = async () => Object.keys((await one<{ w: object | null }>("SELECT view->'columnWidths' AS w FROM app.database_view WHERE database_id = $1", [id]))?.w ?? {}).length;
    await expect.poll(widths).toBe(1);
    expect(await stored(id)).toEqual([]);
    await network.on();
    await expect.poll(() => stored(id), { timeout: 30_000 }).toEqual(["sum"]);
    expect(await widths()).toBe(1);
    await expect(under(b.page, "Cost")).toHaveText("Sum 11");
  });
});

test.describe("numbers on the right (decision 0173)", () => {
  /** Where an element's words start and end, against its own box. */
  const words = (el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const [text, box] = [range.getBoundingClientRect(), el.getBoundingClientRect()];
    return { left: text.left - box.left, right: box.right - text.right, middle: (text.top + text.bottom) / 2 - (box.top + box.bottom) / 2 };
  };

  test("positive: a number's heading, cells and total end at the same place, and words start on the left", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await costs(page, [5, 1200]);
    await total(page, "Cost", "Sum");
    const cost = [await cell(page, "Cost", "First").evaluate(words), await cell(page, "Cost", "Second").evaluate(words), await under(page, "Cost").evaluate(words)];
    for (const at of cost) {
      expect(at.right).toBeGreaterThanOrEqual(7);
      expect(at.right).toBeLessThanOrEqual(10);
    }
    expect(cost[0]!.left).toBeGreaterThan(cost[1]!.left);
    // As high in its row as the row's name is.
    const name = await grid(page).getByRole("rowheader").first().evaluate((el) => (el.getBoundingClientRect().top + el.getBoundingClientRect().bottom) / 2);
    const cellMiddle = await cell(page, "Cost", "First").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return (range.getBoundingClientRect().top + range.getBoundingClientRect().bottom) / 2;
    });
    expect(Math.abs(cellMiddle - name)).toBeLessThanOrEqual(1.5);
    const heading = grid(page).getByRole("columnheader", { name: "Cost", exact: true });
    const gap = await heading.evaluate((el) => el.getBoundingClientRect().right - el.querySelector(".column-name")!.getBoundingClientRect().right);
    expect(gap).toBeGreaterThanOrEqual(7);
    expect(gap).toBeLessThanOrEqual(10);
  });

  test("edge case: a number too long for its column keeps its first digits, and is typed on the right", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await costs(page, [5]);
    const it = cell(page, "Cost", "First");
    await it.dblclick();
    await expect(page.getByLabel("Edit Cost")).toHaveCSS("text-align", "right");
    await page.getByLabel("Edit Cost").fill("123456789012345");
    await page.getByLabel("Edit Cost").press("Enter");
    await expect(it).toHaveText("123,456,789,012,345");
    await it.evaluate((el) => (el.style.width = "80px"));
    const at = await it.evaluate(words);
    expect(at.left).toBeGreaterThanOrEqual(7);
    expect(at.right).toBeLessThan(0);
    await expect(it).toHaveCSS("text-overflow", "ellipsis");
  });
});
