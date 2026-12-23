import { expect, test, type Locator, type Page } from "@playwright/test";
import { addProperty, grid, tableWithStatus } from "./databases.ts";
import { closeContexts, editor, newPage, newWorkspace, openSidebar, pageAction, phone, saved, signIn, type } from "./helpers.ts";
import { titledPage } from "./sharing.ts";

/**
 * The workspace on a phone (M1b PR 5; docs/design/m1b-workspace.md, "Phones"), at 375 px by touch: the page list is a
 * drawer, the comments, history and dialogs are full-height sheets, tables scroll inside themselves and never the page,
 * and what a finger touches is at least 44 px. Every other spec runs at this size too (the "-phone" projects); these are
 * the things only a phone has, so they run only there.
 */

test.beforeEach(() => test.skip(!phone(), "only at a phone's size"));
test.afterEach(closeContexts);

const list = (page: Page) => page.getByRole("navigation", { name: "Pages" });
const opener = (page: Page) => page.getByRole("button", { name: /^Pages\b/ });
const width = (page: Page) => page.viewportSize()!.width;
const box = async (l: Locator) => (await l.boundingBox())!;
/** How far the document reaches past the window's width: 0 when nothing scrolls the page sideways. */
/**
 * How far the page scrolls sideways, in px; 0 when it doesn't. When it does, what sticks out past the window's right
 * edge is named, so a failure says which element (fonts differ between machines).
 */
async function sideways(page: Page): Promise<number> {
  const { over, wide } = await page.evaluate(() => {
    const root = document.documentElement;
    const edge = root.clientWidth;
    const wide = [...document.querySelectorAll<HTMLElement>("body *")]
      .filter((e) => e.getBoundingClientRect().right > edge + 0.5 && e.closest(".grid, .sidebar.drawer:not(.open)") === null)
      .slice(0, 5)
      .map((e) => `${e.tagName.toLowerCase()}.${[...e.classList].join(".")} right=${Math.round(e.getBoundingClientRect().right)}`);
    return { over: root.scrollWidth - edge, wide };
  });
  if (over > 0) console.log(`Wider than the window by ${over} px: ${wide.join("; ")}`);
  return over;
}

/** A page with a line of text, open. */
async function pageWith(page: Page, title: string, line: string) {
  await titledPage(page, title);
  await editor(page).click();
  await type(page, line);
  await saved(page);
}

test.describe("positive", () => {
  test("the page list is a drawer: open at the start, closed on a page, opened by its button, closed by Escape or a tap beside it", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "Groceries");
    // On the page, the list is off the screen and the page has it all.
    await expect(list(page)).not.toHaveClass(/\bopen\b/);
    await expect(list(page)).toHaveAttribute("inert", "");
    await expect.poll(async () => (await box(list(page))).x + (await box(list(page))).width).toBeLessThanOrEqual(0);
    expect((await box(editor(page))).width).toBeGreaterThan(width(page) - 80);
    await opener(page).click();
    await expect(list(page)).toHaveClass(/\bopen\b/);
    await expect.poll(async () => (await box(list(page))).x).toBe(0);
    expect((await box(list(page))).width).toBeLessThanOrEqual(320);
    await page.keyboard.press("Escape");
    await expect(list(page)).not.toHaveClass(/\bopen\b/);
    await expect(opener(page)).toBeFocused();
    await opener(page).click();
    // A tap on the page beside the drawer closes it, and changes nothing on the page.
    await page.mouse.click(width(page) - 10, 400);
    await expect(list(page)).not.toHaveClass(/\bopen\b/);
    await expect(page.getByLabel("Page title")).toHaveValue("Groceries");
    // Choosing a page closes it; the start opens it again.
    await newPage(page);
    await expect(list(page)).not.toHaveClass(/\bopen\b/);
    await (await openSidebar(page)).getByRole("link", { name: "Groceries" }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Groceries");
    await expect(list(page)).not.toHaveClass(/\bopen\b/);
    await pageAction(page, "Move to trash");
    await expect(list(page)).toHaveClass(/\bopen\b/);
  });

  test("comments are a full-height sheet, and a thread is started on the text chosen in the page", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await pageWith(page, "Plan", "Launch on Monday");
    const panel = page.getByRole("complementary", { name: "Comments" });
    await expect(panel).toBeHidden();
    await editor(page).locator("p", { hasText: "Launch on Monday" }).selectText();
    await page.getByRole("button", { name: "Comments" }).click();
    const sheet = page.getByRole("dialog", { name: "Comments" });
    await expect(sheet).toBeVisible();
    expect(await box(sheet)).toEqual({ x: 0, y: 0, width: width(page), height: page.viewportSize()!.height });
    await panel.getByRole("button", { name: "Comment", exact: true }).click();
    await panel.getByLabel("New comment on “Launch on Monday”").fill("Or Tuesday?");
    await panel.getByRole("button", { name: "Comment", exact: true }).last().click();
    await expect(panel.getByRole("listitem", { name: "Thread on “Launch on Monday”" })).toContainText("Or Tuesday?");
    await sheet.getByRole("button", { name: "Close" }).first().click();
    await expect(sheet).toBeHidden();
    await expect(page.getByRole("button", { name: "Comments, 1 open" })).toBeVisible();
    await expect(editor(page).locator(".comment-anchor")).toHaveText("Launch on Monday");
    // Tapping the highlighted text leaves the page in front, to edit its words; Comments then opens at that thread.
    await editor(page).locator(".comment-anchor").click();
    await expect(sheet).toBeHidden();
    await expect(editor(page)).toBeFocused();
    await page.getByRole("button", { name: /^Comments/ }).click();
    await expect(panel.getByRole("listitem", { name: "Thread on “Launch on Monday”" })).toHaveClass(/\bactive\b/);
    await expect(panel.getByRole("listitem", { name: "Thread on “Launch on Monday”" })).toBeInViewport();
  });

  test("Share and Move open over the whole screen, and close again", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "Plan");
    for (const [button, name, close] of [
      ["Share", /Share/, "Done"],
      ["Move", /Move/, "Cancel"],
    ] as const) {
      if (button === "Move") await pageAction(page, button);
      else await page.getByRole("button", { name: button, exact: true }).click();
      const dialog = page.getByRole("dialog", { name });
      expect(await box(dialog)).toEqual({ x: 0, y: 0, width: width(page), height: page.viewportSize()!.height });
      await dialog.getByRole("button", { name: close }).click();
      await expect(dialog).toHaveCount(0);
    }
  });
});

test.describe("negative", () => {
  test("nothing scrolls the page sideways: a long title, the page's buttons, a table wider than the phone", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "A title long enough to need more than one line on any phone, and then some more words");
    expect(await sideways(page)).toBe(0);
    await tableWithStatus(page);
    for (const name of ["Notes", "Owner", "Where"]) await addProperty(page, name, async (panel) => void (await panel.getByLabel("Type").selectOption("text")));
    const table = grid(page);
    const scroll = await table.evaluate((g) => ({ inside: g.scrollWidth, shown: g.clientWidth }));
    expect(scroll.inside).toBeGreaterThan(scroll.shown);
    expect(await sideways(page)).toBe(0);
    // It scrolls inside itself; the page stays where it was.
    await table.evaluate((g) => g.scrollBy({ left: 200 }));
    await expect.poll(() => table.evaluate((g) => g.scrollLeft)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.scrollX)).toBe(0);
  });

  test("a closed drawer is out of reach: Tab passes it by", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "Plan");
    // From the document's start, where the list comes first: without inert, the first Tab would land in it.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
      expect(await list(page).evaluate((nav) => nav.contains(document.activeElement))).toBe(false);
    }
    // Shift+Tab from the button doesn't reach it either.
    await opener(page).focus();
    await page.keyboard.press("Shift+Tab");
    expect(await list(page).evaluate((nav) => nav.contains(document.activeElement))).toBe(false);
  });
});

test.describe("positive, a table's names", () => {
  test("an editor's row shows its name beside Open, with no × to crowd it", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "Plan");
    await tableWithStatus(page);
    const name = grid(page).getByRole("rowheader").locator(".row-title");
    await expect(name).toHaveText("First");
    // 10 px when × was there too: "First" showed as its first letter.
    expect((await box(name)).width).toBeGreaterThanOrEqual(40);
    await expect(grid(page).getByRole("button", { name: "Open First" })).toBeVisible();
    await expect(grid(page).getByRole("button", { name: /to the trash/ })).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a page list longer than the screen scrolls in the drawer down to its last links", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await newPage(page);
    // A short screen, for a list longer than it without making dozens of pages.
    await page.setViewportSize({ width: 375, height: 480 });
    const nav = await openSidebar(page);
    await expect.poll(async () => (await box(nav)).x).toBe(0);
    expect(await nav.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    const last = nav.getByRole("link", { name: "Settings", exact: true });
    await last.waitFor();
    // Swiped to the end, as a finger would; again while the list may still be growing.
    await expect(async () => {
      await nav.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
      const { x, y, width: w, height: h } = await box(last);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y + h).toBeLessThanOrEqual(page.viewportSize()!.height);
      // Not under anything: a tap there reaches it.
      expect(await page.evaluate(([cx, cy]) => document.elementFromPoint(cx!, cy!)?.textContent?.trim(), [x + w / 2, y + h / 2])).toBe("Settings");
    }).toPass({ timeout: 15_000 });
  });

  test("what a finger touches is at least 44 px tall", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "Plan");
    const header = page.locator(".page-view header button:visible");
    expect(await header.count()).toBeGreaterThan(2);
    for (const b of await header.all()) expect((await box(b)).height, (await b.textContent()) ?? "").toBeGreaterThanOrEqual(44);
    expect((await box(opener(page))).height).toBeGreaterThanOrEqual(44);
    const nav = await openSidebar(page);
    const touched = nav.locator("a, button, select");
    expect(await touched.count()).toBeGreaterThan(8);
    for (const t of await touched.all()) {
      if (!(await t.isVisible())) continue;
      expect((await box(t)).height, (await t.getAttribute("aria-label")) ?? (await t.textContent()) ?? "").toBeGreaterThanOrEqual(44);
    }
  });

  test("the editor's list opens inside the window's width", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "Plan");
    await editor(page).click();
    await type(page, "A line before the list");
    // "/" opens only at a line's start, near the left: this checks the list fits a phone's width and height. The move
    // in from the right edge, for a caret near it, is menuPlace.test.ts's.
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    const menu = page.getByRole("listbox", { name: "Turn into" });
    await expect(menu).toBeVisible();
    const at = await box(menu);
    expect(at.x).toBeGreaterThanOrEqual(0);
    expect(at.x + at.width).toBeLessThanOrEqual(width(page));
    expect(at.y + at.height).toBeLessThanOrEqual(page.viewportSize()!.height);
  });

  test("turned sideways past 720 px, the list is beside the page again, and back to a drawer when turned back", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await titledPage(page, "Plan");
    await page.setViewportSize({ width: 812, height: 375 });
    await expect(list(page)).toHaveClass("sidebar");
    await expect(list(page)).not.toHaveAttribute("inert");
    await expect(opener(page)).toHaveCount(0);
    // Nothing to say beside a page without comments; asked for, they're beside it and don't cover it when turned back.
    const comments = page.getByRole("complementary", { name: "Comments" });
    await expect(comments).toBeHidden();
    await page.getByRole("button", { name: "Comments" }).click();
    await expect(comments).toBeVisible();
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(list(page)).toHaveClass(/\bdrawer\b/);
    await expect(list(page)).toHaveAttribute("inert", "");
    await expect(page.getByRole("complementary", { name: "Comments" })).toBeHidden();
  });
});
