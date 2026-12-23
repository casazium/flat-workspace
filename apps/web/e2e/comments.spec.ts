import { expect, test, type Page } from "@playwright/test";
import { closeComments, closeContexts, editor, newWorkspace, openComments, saved, signIn, type, openSidebar } from "./helpers.ts";
import { inviteFrom, ownerAndGuest, query, shareWithGus, sidebar, titledPage } from "./sharing.ts";

/**
 * Comments (M5 PR 1; docs/design/m5-comments.md): threads on a page's text, synced as rows. Two members comment on one
 * page and see each other's threads, replies and resolves live; a guest shared at the comment level comments on a page
 * they can't edit, and loses its comments when the share goes; a comment written offline reaches everyone once the
 * device is back.
 */

// Hidden too: on a phone the panel is in a closed sheet, and its text is still checked there.
const panel = (page: Page) => page.getByRole("complementary", { name: "Comments", includeHidden: true });
const thread = (page: Page, quote: string) => panel(page).getByRole("listitem", { name: `Thread on “${quote}”`, includeHidden: true });
const commentsOn = (pageId: string) =>
  query<{ author: string; text: string }>(
    `SELECT u.email AS author, c.body->'content'->0->'content'->0->>'text' AS text FROM app.comment c JOIN auth."user" u ON u.id = c.author_id WHERE c.page_id = $1 ORDER BY c.created_at`,
    [pageId],
  );

/** Selects the paragraph holding `text` in the page and starts a thread on it with `comment`. */
async function commentOn(page: Page, text: string, comment: string) {
  await closeComments(page);
  await editor(page).locator("p", { hasText: text }).selectText();
  await (await openComments(page)).getByRole("button", { name: "Comment", exact: true }).click();
  const box = panel(page).getByLabel(`New comment on “${text}”`);
  await box.fill(comment);
  await panel(page).getByRole("button", { name: "Comment", exact: true }).last().click();
  await expect(box).toHaveCount(0);
  // Back to the page, as a person on a phone would go once the comment is sent.
  await closeComments(page);
}

/** An owner's page "Plan" with one line of text, saved. */
async function planWith(owner: Page, line: string): Promise<string> {
  const planId = await titledPage(owner, "Plan");
  await editor(owner).click();
  await type(owner, line);
  await saved(owner);
  return planId;
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("two members comment on one page and see each other's threads, replies and resolves live", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const planId = await planWith(owner.page, "Launch on Monday");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await (await openSidebar(owner.page)).getByRole("link", { name: "Plan" }).click();
    await (await openSidebar(mel.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(editor(mel.page)).toContainText("Launch on Monday", { timeout: 30_000 });

    await commentOn(owner.page, "Launch on Monday", "Monday or Tuesday?");
    await expect(thread(mel.page, "Launch on Monday")).toContainText("Monday or Tuesday?", { timeout: 30_000 });
    await expect(thread(mel.page, "Launch on Monday")).toContainText("Olu");
    // The commented text is highlighted on both devices.
    await expect(editor(mel.page).locator(".comment-anchor")).toHaveText("Launch on Monday");
    await expect(editor(owner.page).locator(".comment-anchor")).toHaveText("Launch on Monday");

    await openComments(mel.page);
    await thread(mel.page, "Launch on Monday").getByRole("button", { name: "Reply" }).click();
    await thread(mel.page, "Launch on Monday").getByLabel("Reply").fill("Monday.");
    await thread(mel.page, "Launch on Monday").getByRole("button", { name: "Send" }).click();
    await expect(thread(owner.page, "Launch on Monday")).toContainText("Monday.", { timeout: 30_000 });
    await expect.poll(() => commentsOn(planId), { timeout: 30_000 }).toEqual([
      { author: owner.email, text: "Monday or Tuesday?" },
      { author: mel.email, text: "Monday." },
    ]);

    await openComments(owner.page);
    await thread(owner.page, "Launch on Monday").getByRole("button", { name: "Resolve" }).click();
    await expect(thread(mel.page, "Launch on Monday")).toHaveCount(0, { timeout: 30_000 });
    await expect(editor(mel.page).locator(".comment-anchor")).toHaveCount(0);
    await (await openComments(mel.page)).getByLabel("Show resolved (1)").check();
    await expect(thread(mel.page, "Launch on Monday")).toContainText("Resolved");
  });

  test("a guest shared at the comment level comments on a page they can't edit, and the owner sees it", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await type(owner.page, "Budget is final");
    await saved(owner.page);
    const dialog = await shareWithGus(owner.page, "comment");
    await expect(dialog.getByLabel("Access for Gus")).toHaveValue("comment");
    await dialog.getByRole("button", { name: "Done" }).click();

    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(editor(gus.page)).toContainText("Budget is final", { timeout: 30_000 });
    await expect(gus.page.getByRole("status").filter({ hasText: "View only" })).toBeVisible({ timeout: 30_000 });
    await expect(editor(gus.page)).toHaveAttribute("contenteditable", "false");

    await commentOn(gus.page, "Budget is final", "Is it?");
    await expect(thread(owner.page, "Budget is final")).toContainText("Is it?", { timeout: 30_000 });
    await expect(thread(owner.page, "Budget is final")).toContainText("Gus");
    await expect.poll(() => commentsOn(planId), { timeout: 30_000 }).toEqual([{ author: gus.email, text: "Is it?" }]);
  });
});

test.describe("negative", () => {
  test("a guest who can only view reads the comments but can't add one, and loses them when the share goes", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await type(owner.page, "Ship it");
    await saved(owner.page);
    await commentOn(owner.page, "Ship it", "Agreed");
    const dialog = await shareWithGus(owner.page, "view");

    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(thread(gus.page, "Ship it")).toContainText("Agreed", { timeout: 30_000 });
    // Shown, so the checks below look at what Gus could use, on a phone too.
    await openComments(gus.page);
    await expect(panel(gus.page).getByRole("button", { name: "Comment", exact: true })).toHaveCount(0);
    await expect(thread(gus.page, "Ship it").getByRole("button", { name: "Reply" })).toHaveCount(0);
    await expect(thread(gus.page, "Ship it").getByRole("button", { name: "Resolve" })).toHaveCount(0);

    await dialog.getByRole("button", { name: "Stop sharing with Gus" }).click();
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => gus.page.evaluate(() => document.querySelectorAll(".comments .thread").length), { timeout: 30_000 }).toBe(0);
  });
});

test.describe("edge cases", () => {
  test("a comment written offline shows at once, and reaches the server and the guest once the device is back", async ({ browser }) => {
    const { owner, gus, network, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await type(owner.page, "Offline note");
    await saved(owner.page);
    const dialog = await shareWithGus(owner.page, "comment");
    await dialog.getByRole("button", { name: "Done" }).click();
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(editor(gus.page)).toContainText("Offline note", { timeout: 30_000 });

    await network.off();
    await commentOn(owner.page, "Offline note", "Written on a plane");
    await expect(thread(owner.page, "Offline note")).toContainText("Written on a plane");
    await expect(thread(owner.page, "Offline note")).toContainText("You");
    // Nothing reaches the server while the device is offline.
    await owner.page.waitForTimeout(1_000);
    expect(await commentsOn(planId)).toEqual([]);

    await network.on();
    await expect.poll(() => commentsOn(planId), { timeout: 30_000 }).toEqual([{ author: owner.email, text: "Written on a plane" }]);
    await expect(thread(gus.page, "Offline note")).toContainText("Written on a plane", { timeout: 30_000 });
  });
});
