import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newWorkspace, phone, saved, signIn, type } from "./helpers.ts";
import { titledPage } from "./sharing.ts";

/** Writing (decision 0125): formatting and links from the selection toolbar, and the hint on an empty page. */
test.afterEach(closeContexts);

const toolbar = (page: Page) => page.getByRole("toolbar", { name: "Selected text" });
/** Selects `words` in the page's paragraph that holds them. */
async function select(page: Page, words: string) {
  const p = editor(page).locator("p", { hasText: words });
  await p.evaluate((el, w) => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let text = walk.nextNode();
    while (text !== null && !text.textContent!.includes(w)) text = walk.nextNode();
    if (text === null) throw new Error(`no text ${w}`);
    const at = text.textContent!.indexOf(w);
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, at + w.length);
    const sel = getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
  }, words);
  await expect(toolbar(page)).toBeVisible();
}

test.describe("positive", () => {
  test("an empty page says how to start; selected words take bold and a link, which stay after a reload", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Notes");
    const first = editor(page).locator("p").first();
    await expect(first).toHaveAttribute("data-hint", /type \//);
    // Nothing to move on an empty page, and no handle until the pointer is on a block.
    await expect(page.locator(".drag-handle")).toBeHidden();
    await first.hover();
    await expect(page.locator(".drag-handle")).toBeHidden();
    await editor(page).click();
    await type(page, "Read the brief today");
    await expect(editor(page).locator(".empty-hint")).toHaveCount(0);
    if (!phone()) {
      await page.mouse.move(0, 0);
      await editor(page).locator("p").first().hover();
      await expect(page.locator(".drag-handle")).toBeVisible();
    }

    await select(page, "brief");
    await toolbar(page).getByRole("button", { name: "Bold" }).click();
    await expect(toolbar(page).getByRole("button", { name: "Bold" })).toHaveAttribute("aria-pressed", "true");
    await toolbar(page).getByRole("button", { name: "Link" }).click();
    const address = page.getByLabel("Link address");
    await expect(address).toBeFocused();
    await address.fill("example.com/brief");
    await address.press("Enter");
    await expect(editor(page).locator("strong a, a strong")).toHaveText("brief");
    await expect(editor(page).locator("a")).toHaveAttribute("href", "https://example.com/brief");
    await saved(page);
    await page.reload();
    await expect(editor(page).locator("a")).toHaveAttribute("href", "https://example.com/brief", { timeout: 30_000 });
    await expect(editor(page).locator("strong")).toHaveText("brief");
  });
});

test.describe("negative", () => {
  test("an address that isn't one is refused and nothing is linked; a plain click on a link stays in the app", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Notes");
    await editor(page).click();
    await type(page, "Click here please");
    await select(page, "here");
    await toolbar(page).getByRole("button", { name: "Link" }).click();
    await page.getByLabel("Link address").fill("javascript:alert(1)");
    await page.getByLabel("Link address").press("Enter");
    await expect(page.getByRole("alert")).toHaveText("That isn't a web or email address.");
    await expect(editor(page).locator("a")).toHaveCount(0);
    await page.getByLabel("Link address").fill("e.com");
    await page.getByLabel("Link address").press("Enter");
    const url = page.url();
    await page.evaluate(() => {
      const w = window as unknown as { opened: string[] };
      w.opened = [];
      window.open = (href) => (w.opened.push(String(href)), null);
    });
    const opened = () => page.evaluate(() => (window as unknown as { opened: string[] }).opened);
    // On a phone a tap selects the word, and the toolbar is how to open it.
    if (!phone()) {
      await editor(page).locator("a").click();
      await expect(page).toHaveURL(url);
      expect(await opened()).toEqual([]);
      await editor(page).locator("a").click({ modifiers: ["ControlOrMeta"] });
      await expect.poll(opened).toEqual(["https://e.com"]);
    }
  });
});

test.describe("edge cases", () => {
  test("keys format too, and Escape in the address goes back to the words", async ({ browser }) => {
    test.skip(phone(), "no keyboard shortcuts on a phone");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Notes");
    await editor(page).click();
    await type(page, "Mind the gap");
    await select(page, "gap");
    await page.keyboard.press("ControlOrMeta+i");
    await expect(editor(page).locator("em")).toHaveText("gap");
    await expect(toolbar(page).getByRole("button", { name: "Italic" })).toHaveAttribute("aria-pressed", "true");
    await toolbar(page).getByRole("button", { name: "Link" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("Link address")).toHaveCount(0);
    await expect(editor(page)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+b");
    await expect(editor(page).locator("strong")).toHaveText("gap");
  });
});
