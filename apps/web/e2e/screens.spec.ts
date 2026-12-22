import { expect, test, type Locator, type Page } from "@playwright/test";
import { one, pageLinks } from "./databases.ts";
import { closeContexts, newWorkspace, openScreen, openSidebar, phone, signIn } from "./helpers.ts";

/** What a link opens is in view, however long the page list and wherever it and the page are scrolled (decision 0123). */
test.afterEach(closeContexts);

/** An owner in a workspace with `count` pages at the top of the list and `trashed` in the trash, written straight to the table. */
async function longList(browser: Parameters<typeof signIn>[0], count = 80, trashed = 0): Promise<Page> {
  const { workspaceId, invite } = newWorkspace(false, "Long list", "owner");
  await one(
    `INSERT INTO app.page (id, workspace_id, title, sort_key, trashed_at) SELECT $1 || '_' || n, $1, 'Page ' || n, 'a' || lpad(n::text, 4, '0'), CASE WHEN n > $2::int THEN now() END FROM generate_series(1, $2::int + $3::int) n`,
    [workspaceId, count, trashed],
  );
  const { page } = await signIn(browser, invite, "Olive");
  await expect(pageLinks(page)).toHaveCount(count, { timeout: 45_000 });
  return page;
}
const scrolledTo = (page: Page) => page.evaluate(() => Math.round(window.scrollY));
/** Makes the page long and scrolls down it. The style outlives a move inside the app, so Back finds the page as tall. */
async function scrollPageDown(page: Page): Promise<void> {
  await page.addStyleTag({ content: ".main { min-height: 3000px; }" });
  await page.evaluate(() => window.scrollTo(0, 1200));
  await expect.poll(() => scrolledTo(page)).toBe(1200);
}
/** Follows the link as a person does: scrolling whatever holds it until it shows. */
const press = async (link: Locator) => {
  await link.scrollIntoViewIfNeeded();
  await link.click();
};

test.describe("positive", () => {
  test("a screen linked from the end of a long page list opens in view", async ({ browser }) => {
    const page = await longList(browser);
    const nav = await openSidebar(page);
    const link = nav.getByRole("link", { name: "Settings", exact: true });
    // Off the screen before the list is scrolled, or this would show nothing.
    await nav.evaluate((el) => el.scrollTo(0, 0));
    await expect(link).not.toBeInViewport();
    await press(link);
    await expect(page.getByRole("heading", { name: "General", level: 1 })).toBeInViewport();
    expect(await scrolledTo(page)).toBe(0);
    for (const name of ["Export", "Import", "Members"] as const) {
      await scrollPageDown(page);
      await openScreen(page, name);
      await expect(page.getByRole("heading", { name: new RegExp(`^${name}`), level: 1 })).toBeInViewport();
      expect(await scrolledTo(page)).toBe(0);
    }
  });

  test("a page opened from another, scrolled down, starts at its top, and back finds its place", async ({ browser }) => {
    const page = await longList(browser, 3);
    await (await openSidebar(page)).getByRole("link", { name: "Page 1", exact: true }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Page 1");
    await scrollPageDown(page);
    await (await openSidebar(page)).getByRole("link", { name: "Page 2", exact: true }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Page 2");
    await expect(page.getByLabel("Page title")).toBeInViewport();
    expect(await scrolledTo(page)).toBe(0);
    await page.goBack();
    await expect(page.getByLabel("Page title")).toHaveValue("Page 1");
    await expect.poll(() => scrolledTo(page)).toBe(1200);
  });
});

test.describe("negative", () => {
  test("scrolling the page doesn't move the list, nor the list the page", async ({ browser }) => {
    test.skip(phone(), "the list is a drawer over the page there (phone.spec.ts)");
    const page = await longList(browser);
    const nav = await openSidebar(page);
    await press(nav.getByRole("link", { name: "Settings", exact: true }));
    await expect(page.getByRole("heading", { name: "General", exact: true })).toBeVisible();
    const list = await nav.evaluate((el) => el.scrollTop);
    expect(list).toBeGreaterThan(0);
    await scrollPageDown(page);
    // Still beside the page, the same links showing.
    await expect(nav.getByRole("link", { name: "Settings", exact: true })).toBeInViewport();
    expect(await nav.evaluate((el) => [el.scrollTop, Math.round(el.getBoundingClientRect().top)])).toEqual([list, 0]);
    await nav.evaluate((el) => el.scrollTo(0, 0));
    expect(await scrolledTo(page)).toBe(1200);
  });
});

test.describe("edge cases", () => {
  test("the trash, which opens below its button at the end of the list, comes into view", async ({ browser }) => {
    const page = await longList(browser);
    const nav = await openSidebar(page);
    await press(nav.getByRole("button", { name: "Trash" }));
    await expect(nav.getByText("The trash is empty.")).toBeInViewport({ ratio: 0.9 });
  });

  test("the trash's pages, read after it opens, come into view with it", async ({ browser }) => {
    const page = await longList(browser, 80, 6);
    const nav = await openSidebar(page);
    await press(nav.getByRole("button", { name: "Trash" }));
    const rows = nav.getByRole("list", { name: "Trash" }).getByRole("listitem");
    await expect(rows).toHaveCount(6);
    await expect(rows.first()).toBeInViewport({ ratio: 0.9 });
    await expect(rows.last()).toBeInViewport({ ratio: 0.9 });
  });

  test("a list shorter than the window fills its height, with its last links at the bottom", async ({ browser }) => {
    test.skip(phone(), "the list is a drawer over the page there (phone.spec.ts)");
    const page = await longList(browser, 1);
    const nav = await openSidebar(page);
    const [height, over] = await nav.evaluate((el) => [el.getBoundingClientRect().height, el.scrollHeight - el.clientHeight]);
    expect(height).toBe(page.viewportSize()!.height);
    expect(over).toBe(0);
    await expect(nav.getByRole("link", { name: "Settings", exact: true })).toBeInViewport();
  });
});
