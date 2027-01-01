import { expect, test, type Page } from "@playwright/test";
import { caretAfter, closeContexts, editor, openSidebar, saved } from "./helpers.ts";
import { ownerAndGuest, shareWithGus } from "./sharing.ts";

/**
 * Tables on a page stay whole (decision 0204), on the whole stack: the page service refuses a page where a table's rows
 * differ in width, so what each test does must be saved, and be what a guest then sees.
 */
test.afterEach(closeContexts);

const MERGED = "<table><tr><td colspan=2>Title</td></tr><tr><td><ul><li>one</li><li>two</li></ul></td><td>b</td></tr><tr><td rowspan=2>c</td><td>d</td></tr><tr><td>e</td></tr></table><p>after</p>";
const GRID = "<table><tr><td>aa</td><td>bb</td><td>cc</td></tr><tr><td>dd</td><td>ee</td><td>ff</td></tr><tr><td>gg</td><td>hh</td><td>ii</td></tr></table><p>after</p>";

async function pasteHtml(page: Page, html: string): Promise<void> {
  await editor(page).evaluate((dom, text) => {
    const data = new DataTransfer();
    data.setData("text/html", text);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    dom.dispatchEvent(event);
  }, html);
}
/** Each table's rows, a cell's lines apart by "|". */
const tables = (page: Page) =>
  editor(page).locator("table").evaluateAll((all) => all.map((t) => [...(t as HTMLTableElement).rows].map((r) => [...r.cells].map((c) => [...c.querySelectorAll("p")].map((q) => q.textContent).join("|")))));
const cell = (page: Page, text: string) => editor(page).locator("td", { hasText: text });
/** Selects from one cell's words to the end of another's, as a mouse does. */
async function drag(page: Page, from: string, to: string): Promise<void> {
  const words = (text: string) => cell(page, text).locator("p").evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p);
    const { left, right, top, height } = range.getBoundingClientRect();
    return { left, right, y: top + height / 2 };
  });
  await cell(page, from).scrollIntoViewIfNeeded();
  const [a, b] = [await words(from), await words(to)];
  await page.mouse.move(a.left + 1, a.y);
  await page.mouse.down();
  await page.mouse.move((a.left + b.right) / 2, (a.y + b.y) / 2, { steps: 4 });
  await page.mouse.move(b.right + 1, b.y, { steps: 4 });
  await page.mouse.up();
}
async function start(browser: Parameters<typeof ownerAndGuest>[0], html: string) {
  const { owner, gus } = await ownerAndGuest(browser);
  await editor(owner.page).click();
  await owner.page.keyboard.type("plan words");
  await saved(owner.page);
  await (await shareWithGus(owner.page, "view")).getByRole("button", { name: "Done" }).click();
  await caretAfter(owner.page, "plan words");
  await owner.page.keyboard.press("Enter");
  await pasteHtml(owner.page, html);
  const both = async (rows: string[][][]) => {
    await expect.poll(() => tables(owner.page)).toEqual(rows);
    await saved(owner.page);
    await expect.poll(() => tables(gus.page), { timeout: 30_000 }).toEqual(rows);
  };
  await (await openSidebar(gus.page)).getByRole("link", { name: "Plan", exact: true }).click({ timeout: 30_000 });
  await expect(editor(gus.page)).toContainText("after", { timeout: 30_000 });
  return { page: owner.page, both };
}

test.describe("positive", () => {
  test("a table with merged cells and a list in one is pasted, saved and seen by a guest", async ({ browser }) => {
    const { page, both } = await start(browser, MERGED);
    await both([[["Title", ""], ["one|two", "b"], ["c", "d"], ["", "e"]]]);
    await caretAfter(page, "Title");
    await page.keyboard.type("!");
    await both([[["Title!", ""], ["one|two", "b"], ["c", "d"], ["", "e"]]]);
  });

  test("typing and deleting over cells selected with the mouse empties them and keeps them", async ({ browser }) => {
    const { page, both } = await start(browser, GRID);
    // Edits less than half a second apart are undone together.
    await page.waitForTimeout(600);
    await drag(page, "bb", "dd");
    await page.keyboard.type("xy");
    await both([[["aa", "xy", ""], ["", "ee", "ff"], ["gg", "hh", "ii"]]]);
    await page.keyboard.press("ControlOrMeta+z");
    await both([[["aa", "bb", "cc"], ["dd", "ee", "ff"], ["gg", "hh", "ii"]]]);
    await drag(page, "gg", "ii");
    await page.keyboard.press("Backspace");
    await expect.poll(async () => (await tables(page))[0]![2]).toEqual(["", "", ""]);
    await page.keyboard.press("Backspace");
    await expect.poll(async () => (await tables(page))[0]!.length).toBe(2);
    await both([[["aa", "bb", "cc"], ["dd", "ee", "ff"]]]);
  });
});

test.describe("negative", () => {
  test("a picture from another site in a cell, and a table without cells, don't stop the page from saving", async ({ browser }) => {
    const { both } = await start(browser, '<table></table><table><tr><td colspan="-1">a<figure data-type="image" data-url="javascript:alert(1)"></figure></td></tr><tr><td>b</td><td>c</td></tr></table><p>after</p>');
    await both([[["a", ""], ["b", "c"]]]);
  });
});

test.describe("edge cases", () => {
  test("cells copied and cut with the browser's own clipboard are pasted over others, and below the table", async ({ browser }) => {
    const { page, both } = await start(browser, GRID);
    await drag(page, "bb", "dd");
    await page.keyboard.press("ControlOrMeta+c");
    await caretAfter(page, "after");
    await page.keyboard.press("Enter");
    await page.keyboard.press("ControlOrMeta+v");
    const grid = [["aa", "bb", "cc"], ["dd", "ee", "ff"], ["gg", "hh", "ii"]];
    await both([grid, [["", "bb", "cc"], ["dd", "", ""]]]);
    await drag(page, "ee", "ff");
    await page.keyboard.press("ControlOrMeta+x");
    await expect.poll(async () => (await tables(page))[0]).toEqual([["aa", "bb", "cc"], ["dd", "", ""], ["gg", "hh", "ii"]]);
    await caretAfter(page, "hh");
    await page.keyboard.press("ControlOrMeta+v");
    await both([[["aa", "bb", "cc"], ["dd", "", ""], ["gg", "ee", "ff"]], [["", "bb", "cc"], ["dd", "", ""]]]);
  });

  test("cells cut and pasted back at once are where they were, and a dragged list lands in the cell it is dropped on", async ({ browser }) => {
    const { page, both } = await start(browser, `${GRID}<ul><li>li1</li><li>li2</li></ul><p>last</p>`);
    await drag(page, "bb", "dd");
    await page.keyboard.press("ControlOrMeta+x");
    await expect.poll(async () => (await tables(page))[0]![0]).toEqual(["aa", "", ""]);
    await page.keyboard.press("ControlOrMeta+v");
    const grid = [["aa", "bb", "cc"], ["dd", "ee", "ff"], ["gg", "hh", "ii"]];
    await both([grid]);
    // A drop as the browser sends it, from another window.
    await cell(page, "ee").evaluate((td) => {
      const data = new DataTransfer();
      data.setData("text/html", "<ul><li>one</li><li>two</li></ul>");
      const { left, top, width, height } = td.getBoundingClientRect();
      const event = new MouseEvent("drop", { bubbles: true, cancelable: true, clientX: left + width - 3, clientY: top + height / 2 });
      Object.defineProperty(event, "dataTransfer", { value: data });
      td.dispatchEvent(event);
    });
    await both([[["aa", "bb", "cc"], ["dd", "eeone|two", "ff"], ["gg", "hh", "ii"]]]);
  });
});
