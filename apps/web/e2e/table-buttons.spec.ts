import { expect, test, type Locator, type Page } from "@playwright/test";
import { caretAfter, closeContexts, editor, openSidebar, saved } from "./helpers.ts";
import { ownerAndGuest, shareWithGus } from "./sharing.ts";

/**
 * The buttons at a page table's edges (decision 0205), on the whole stack: what each does is saved, and is what the other
 * person then sees, also when both change the table at once.
 */
test.afterEach(closeContexts);

const GRID = [["aa", "bb"], ["cc", "dd"]];
const tables = (page: Page) =>
  editor(page).locator("table").evaluateAll((all) => all.map((t) => [...(t as HTMLTableElement).rows].map((r) => [...r.cells].map((c) => c.innerText.trim() + (c.tagName === "TH" ? "*" : "")))));
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
async function choose(page: Page, name: string, item: string): Promise<void> {
  await button(page, name).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
/** Opened by both, with a table typed by the owner. */
async function start(browser: Parameters<typeof ownerAndGuest>[0], access: "view" | "edit") {
  const { owner, gus } = await ownerAndGuest(browser);
  await editor(owner.page).click();
  await owner.page.keyboard.type("plan words");
  await saved(owner.page);
  await (await shareWithGus(owner.page, access)).getByRole("button", { name: "Done" }).click();
  await caretAfter(owner.page, "plan words");
  await owner.page.keyboard.press("Enter");
  await owner.page.keyboard.type("/table");
  await owner.page.keyboard.press("Enter");
  for (const text of ["aa", "bb", "", "cc", "dd"]) {
    await owner.page.keyboard.type(text);
    await owner.page.keyboard.press("Tab");
  }
  await expect.poll(() => tables(owner.page)).toEqual([[["aa", "bb", ""], ["cc", "dd", ""]]]);
  await choose(owner.page, "Column 3", "Delete column");
  await saved(owner.page);
  await (await openSidebar(gus.page)).getByRole("link", { name: "Plan", exact: true }).click({ timeout: 30_000 });
  await expect.poll(() => tables(gus.page), { timeout: 30_000 }).toEqual([GRID]);
  const both = async (rows: string[][][]) => {
    await expect.poll(() => tables(owner.page), { timeout: 30_000 }).toEqual(rows);
    await saved(owner.page);
    await expect.poll(() => tables(gus.page), { timeout: 30_000 }).toEqual(rows);
  };
  return { owner: owner.page, gus: gus.page, both };
}
const middle = async (what: Locator) => {
  const box = (await what.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, ...{ width: box.width, height: box.height, left: box.x, top: box.y } };
};

test.describe("positive", () => {
  test("rows and columns are added, moved, made headers and taken out with the buttons", async ({ browser }) => {
    const { owner, both } = await start(browser, "view");
    await caretAfter(owner, "cc");
    await choose(owner, "Row 2", "Insert above");
    await owner.keyboard.type("new");
    await both([[["aa", "bb"], ["new", ""], ["cc", "dd"]]]);
    await choose(owner, "Column 1", "Move right");
    await both([[["bb", "aa"], ["", "new"], ["dd", "cc"]]]);
    await button(owner, "Add a column").click();
    await owner.keyboard.type("top");
    await button(owner, "Add a row").click();
    await owner.keyboard.type("end");
    await both([[["bb", "aa", "top"], ["", "new", ""], ["dd", "cc", ""], ["end", "", ""]]]);
    await caretAfter(owner, "bb");
    await choose(owner, "Row 1", "Use as a header");
    await both([[["bb*", "aa*", "top*"], ["", "new", ""], ["dd", "cc", ""], ["end", "", ""]]]);
    // Edits less than half a second apart are undone together.
    await owner.waitForTimeout(600);
    await choose(owner, "Column 1", "Delete column");
    await both([[["aa*", "top*"], ["new", ""], ["cc", ""], ["", ""]]]);
    await owner.keyboard.press("ControlOrMeta+z");
    await both([[["bb*", "aa*", "top*"], ["", "new", ""], ["dd", "cc", ""], ["end", "", ""]]]);
  });

  test("one adds a column without a connection while the other adds a row, and both are kept", async ({ browser }) => {
    const { owner, gus, both } = await start(browser, "edit");
    await caretAfter(owner, "aa");
    await owner.context().setOffline(true);
    await choose(owner, "Column 1", "Insert right");
    await owner.keyboard.type("mid");
    await expect.poll(() => tables(owner)).toEqual([[["aa", "mid", "bb"], ["cc", "", "dd"]]]);
    await caretAfter(gus, "cc");
    await choose(gus, "Row 2", "Insert below");
    await gus.keyboard.type("row");
    await saved(gus);
    // WebKit keeps a connection that is already open, and then the two changes only cross.
    await expect.poll(async () => (await tables(gus))[0]!.length).toBe(3);
    await owner.context().setOffline(false);
    await both([[["aa", "mid", "bb"], ["cc", "", "dd"], ["row", "", ""]]]);
    await expect(owner.locator(".recovered")).toHaveCount(0);
    // And the page goes on being saved, from both.
    await caretAfter(gus, "row");
    await gus.keyboard.type("!");
    await caretAfter(owner, "mid");
    await owner.keyboard.type("!");
    await both([[["aa", "mid!", "bb"], ["cc", "", "dd"], ["row!", "", ""]]]);
  });

  test("the slash menu in a cell does the same", async ({ browser }) => {
    const { owner, both } = await start(browser, "view");
    await caretAfter(owner, "dd");
    await owner.keyboard.press("Enter");
    await owner.keyboard.type("/quote");
    await expect(owner.getByRole("option")).toHaveCount(0);
    for (let i = 0; i < 5; i++) await owner.keyboard.press("Backspace");
    await owner.keyboard.type("insert");
    await expect(owner.getByRole("option")).toHaveCount(4);
    await owner.keyboard.press("ArrowDown");
    await owner.keyboard.press("Enter");
    await owner.keyboard.type("ee");
    await both([[...GRID, ["", "ee"]]]);
    // Chosen by mouse or finger, which leaves the page the keyboard and the table its buttons.
    await owner.keyboard.press("Enter");
    await owner.keyboard.type("/below");
    await owner.getByRole("option", { name: "Insert row below" }).click();
    await both([[...GRID, ["", "ee"], ["", ""]]]);
    await expect(owner.getByRole("button", { name: "Row 4", exact: true })).toBeVisible();
    await expect(owner.getByRole("button", { name: "Add a column" })).toBeVisible();
  });
});

test.describe("negative", () => {
  test("someone who can only read has no buttons, and nor does a table nobody is at", async ({ browser }) => {
    const { owner, gus } = await start(browser, "view");
    await editor(gus).locator("td").first().click();
    await editor(gus).locator("td").first().hover();
    await expect(gus.locator(".table-button")).toHaveCount(0);
    await caretAfter(owner, "aa");
    await expect(button(owner, "Row 1")).toBeVisible();
    await caretAfter(owner, "plan words");
    await expect(button(owner, "Row 1")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("each button is at its edge, large enough for a finger on a phone, and follows the table", async ({ browser, isMobile }) => {
    const { owner } = await start(browser, "view");
    await caretAfter(owner, "dd");
    const check = async () => {
      const table = await middle(editor(owner).locator("table"));
      const cell = await middle(editor(owner).locator("td", { hasText: "dd" }));
      const [row, column, addRow, addColumn] = await Promise.all(["Row 2", "Column 2", "Add a row", "Add a column"].map((name) => middle(button(owner, name))));
      const width = await owner.evaluate(() => document.documentElement.clientWidth);
      expect(Math.abs(row!.y - cell.y)).toBeLessThan(2);
      expect(Math.abs(column!.x - cell.x)).toBeLessThan(2);
      expect(row!.left).toBeLessThan(table.left);
      expect(column!.top).toBeLessThan(table.top);
      expect(Math.abs(addRow!.top - (table.top + table.height))).toBeLessThan(4);
      expect(Math.abs(addColumn!.left - (table.left + table.width))).toBeLessThan(4);
      for (const one of [row!, column!, addRow!, addColumn!]) {
        expect(one.left).toBeGreaterThanOrEqual(0);
        expect(one.left + one.width).toBeLessThanOrEqual(width);
        if (isMobile) expect(Math.min(one.width, one.height)).toBeGreaterThanOrEqual(44);
      }
    };
    await check();
    // What goes above the table moves its buttons too.
    await owner.evaluate(() => void document.querySelector(".ProseMirror > p")!.append("long ".repeat(200)));
    await expect(check).toPass();
  });

  test("a table too wide for the screen scrolls in the page, and its buttons stay on it", async ({ browser, isMobile }) => {
    const { owner } = await start(browser, "view");
    await caretAfter(owner, "bb");
    for (let i = 3; i <= 14; i++) {
      await button(owner, "Add a column").click();
      await expect(button(owner, `Column ${i}`)).toBeVisible();
      await owner.keyboard.type(`c${i}`);
    }
    await saved(owner);
    const sizes = () => owner.evaluate(() => ({ screen: document.documentElement.clientWidth, app: document.documentElement.scrollWidth, narrowest: Math.min(...[...document.querySelectorAll(".ProseMirror td")].map((td) => td.getBoundingClientRect().width)) }));
    const { screen, app, narrowest } = await sizes();
    expect(app).toBe(screen);
    expect(narrowest).toBeGreaterThanOrEqual(40);
    for (const name of ["Row 1", "Column 14", "Add a row", "Add a column"]) {
      const box = await middle(button(owner, name));
      expect(box.left, name).toBeGreaterThanOrEqual(0);
      expect(box.left + box.width, name).toBeLessThanOrEqual(screen);
    }
    if (!isMobile) return;
    // Back at its start, the end and its button are out of sight, and so is that of the cursor's column.
    await editor(owner).evaluate((page) => void (page.scrollLeft = 0));
    await expect(button(owner, "Add a column")).toHaveCount(0);
    await expect(button(owner, "Column 14")).toHaveCount(0);
    await expect(button(owner, "Row 1")).toBeVisible();
  });

  test("the last column takes the table with it, and a table with no cursor in it shows its plus under the mouse", async ({ browser, isMobile }) => {
    const { owner, both } = await start(browser, "view");
    if (!isMobile) {
      await caretAfter(owner, "plan words");
      await expect(button(owner, "Add a row")).toHaveCount(0);
      await editor(owner).locator("td", { hasText: "aa" }).hover();
      await expect(button(owner, "Row 1")).toHaveCount(0);
      await button(owner, "Add a row").click();
      await owner.keyboard.type("ee");
      await both([[...GRID, ["ee", ""]]]);
    }
    await caretAfter(owner, "bb");
    await choose(owner, "Column 2", "Delete column");
    await choose(owner, "Column 1", "Delete column");
    await both([]);
    await expect(owner.locator(".table-button")).toHaveCount(0);
    await owner.keyboard.type("after the table");
    await expect(editor(owner)).toContainText("after the table");
  });

  test("the menus answer to the keyboard, and Escape changes nothing", async ({ browser, isMobile }) => {
    test.skip(isMobile, "a phone has no keys");
    const { owner, both } = await start(browser, "view");
    await caretAfter(owner, "bb");
    await button(owner, "Row 1").focus();
    await owner.keyboard.press("Enter");
    await expect(owner.getByRole("menu", { name: "Row 1" })).toBeVisible();
    await owner.keyboard.press("Escape");
    await expect(button(owner, "Row 1")).toBeFocused();
    await both([GRID]);
    await owner.keyboard.press("ArrowDown");
    await owner.keyboard.press("ArrowDown");
    await owner.keyboard.press("Enter");
    await owner.keyboard.type("x");
    await both([[GRID[0]!, ["", "x"], GRID[1]!]]);
  });
});
