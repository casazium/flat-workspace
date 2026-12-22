import { expect, test } from "@playwright/test";
import { one, pageLinks } from "./databases.ts";
import { closeContexts, editor, newPage, newWorkspace, openSidebar, pageAction, pageActions, phone, saved, signIn, startNew, type } from "./helpers.ts";
import { titledPage } from "./sharing.ts";

/** Everyday steps that seemed to do nothing, or did the wrong thing (decision 0124): naming a page, sharing one, trashing one. */
test.afterEach(closeContexts);

const title = (page: Parameters<typeof editor>[0]) => page.getByLabel("Page title");

test.describe("positive", () => {
  test("a new page takes its name and then its text from the keyboard alone, and is one page", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await startNew(page, "New page");
    await expect(title(page)).toBeFocused();
    await type(page, "Review notes");
    await page.keyboard.press("Enter");
    // Without waiting for the text, which opens once the server has the page.
    await type(page, "First line");
    await expect(editor(page)).toBeFocused({ timeout: 30_000 });
    await expect(title(page)).toHaveValue("Review notes");
    await expect(editor(page).locator("p")).toHaveText(["First line"]);
    await saved(page);
    await expect(pageLinks(page)).toHaveText(["Review notes"]);
  });

  test("Share and Move open in view on a long page, close with Escape, and give the keyboard back", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Long");
    await page.addStyleTag({ content: ".page-text { min-height: 3000px; }" });
    for (const [opener, name] of [
      [page.getByRole("button", { name: "Share", exact: true }), /^Share/],
      [pageActions(page), /^Move/],
    ] as const) {
      // By the keyboard: Safari doesn't give a clicked button the keyboard, so there is nothing to give back.
      await opener.press("Enter");
      if (name.source === "^Move") {
        await expect(page.getByRole("menuitem", { name: "History" })).toBeFocused();
        await page.keyboard.press("m");
        await page.keyboard.press("Enter");
      }
      const dialog = page.getByRole("dialog", { name });
      await expect(dialog.getByRole("heading").first()).toBeInViewport({ ratio: 1 });
      await expect(dialog).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
  });

  test("a page moved to the trash comes back with Undo, its text with it", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Plan");
    await editor(page).click();
    await type(page, "Kept words");
    await saved(page);
    await pageAction(page, "Move to trash");
    const notice = page.locator(".trashed-notice").filter({ hasText: "Moved “Plan” to the trash." });
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(pageLinks(page)).toHaveCount(0);
    await notice.getByRole("button", { name: "Undo" }).click();
    await expect(title(page)).toHaveValue("Plan");
    await expect(editor(page)).toContainText("Kept words", { timeout: 30_000 });
    await expect(notice).toHaveCount(0);
  });

  test("the workspace opens on the page open last, and Back doesn't stop at the bare address", async ({ browser }) => {
    test.skip(phone(), "a phone starts on the page list");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "One");
    await titledPage(page, "Two");
    await (await openSidebar(page)).getByRole("link", { name: "One", exact: true }).click();
    await expect(title(page)).toHaveValue("One");
    await page.evaluate(() => history.pushState(null, "", "/"));
    await page.evaluate(() => dispatchEvent(new PopStateEvent("popstate")));
    await expect(page).toHaveURL(/\/p\//);
    await expect(title(page)).toHaveValue("One");
    await page.goBack();
    await expect(page).toHaveURL(/\/p\//);
  });
});

test.describe("negative", () => {
  test("a double-click on Move to trash takes one page, not the one that opens next", async ({ browser }) => {
    test.skip(phone(), "a phone goes to the page list");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "One");
    await titledPage(page, "Two");
    await pageActions(page).click();
    await page.getByRole("menuitem", { name: "Move to trash" }).dblclick({ delay: 60 });
    await expect(title(page)).toHaveValue("One");
    await expect(pageLinks(page)).toHaveText(["One"]);
    const undo = page.getByRole("button", { name: "Undo" });
    await undo.hover();
    // Still readable under the pointer.
    const colours = await undo.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(el.closest(".trashed-notice")!).backgroundColor]);
    expect(colours[0]).not.toBe(colours[1]);
  });

  test("a press beside a dialog closes it and does nothing to the page behind", async ({ browser }) => {
    test.skip(phone(), "a phone's dialog covers the screen");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Plan");
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const star = (await page.getByRole("button", { name: "Favorite" }).boundingBox())!;
    await page.mouse.click(star.x + star.width / 2, star.y + star.height / 2);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(title(page)).toHaveValue("Plan");
    await expect(page.getByRole("button", { name: "Favorite" })).toHaveAttribute("aria-pressed", "false");
  });
});

test.describe("edge cases", () => {
  test("a page's actions stay on the screen in a narrow window", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "A name long enough to want the whole line for itself");
    if (!phone()) await page.setViewportSize({ width: 760, height: 800 });
    const named = (await title(page).boundingBox())!;
    const share = (await page.getByRole("button", { name: "Share", exact: true }).boundingBox())!;
    // Over the title, which has the whole line (decision 0128).
    expect(share.y + share.height).toBeLessThanOrEqual(named.y + 1);
    expect(named.x + named.width).toBeGreaterThanOrEqual(share.x + share.width);
    for (const button of [page.getByRole("button", { name: "Share", exact: true }), pageActions(page)]) await expect(button).toBeInViewport({ ratio: 1 });
    await pageActions(page).click();
    for (const name of ["History", "Move", "Move to trash"]) await expect(page.getByRole("menuitem", { name, exact: true })).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });

  test("on a phone, the mark for something waiting doesn't cover the word Pages", async ({ browser }) => {
    test.skip(!phone(), "the page list is always beside the page there");
    const { workspaceId, invite } = newWorkspace();
    const { page, email } = await signIn(browser, invite, "Ada");
    await newPage(page);
    await one(
      `INSERT INTO app.notification (id, workspace_id, user_id, kind, page_id, actor_id, excerpt) SELECT 'n_' || md5(random()::text), $1, u.id, 'mention', $3, u.id, 'Hello' FROM auth."user" u WHERE u.email = $2`,
      [workspaceId, email, new URL(page.url()).pathname.slice(3)],
    );
    const button = page.getByRole("button", { name: "Pages, 1 unread" });
    await expect(button).toBeVisible({ timeout: 30_000 });
    const over = await button.evaluate((el) => {
      const mark = el.querySelector(".news")!.getBoundingClientRect();
      const word = document.createRange();
      word.selectNode([...el.childNodes].find((n) => n.textContent!.trim() === "Pages")!);
      const rects = [...word.getClientRects()].filter((r) => r.width > 0);
      return mark.right - Math.min(...rects.map((r) => r.left));
    });
    expect(over).toBeLessThanOrEqual(1);
  });
});
