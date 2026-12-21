import { expect, test, type Page } from "@playwright/test";
import { closeComments, closeContexts, editor, newWorkspace, openComments, openSidebar, saved, signIn, type } from "./helpers.ts";
import { inviteFrom, ownerAndGuest, query, shareWithGus, sidebar, titledPage, visit } from "./sharing.ts";

/**
 * Page history (M5 PR 4; docs/design/m5-comments.md): the versions the page service keeps, read and restored in the app.
 * One member puts an old version back while another has the page open, and puts the page back again.
 */

const history = (page: Page) => page.getByRole("complementary", { name: "Page history" });
const oldVersion = (page: Page) => page.getByRole("region", { name: "Old version" });
const versions = (page: Page) => history(page).locator("ol.versions > li").filter({ has: page.locator("time") });
const keptOf = (pageId: string) => query<{ kind: string; title: string }>("SELECT kind, title FROM page_bodies.page_history WHERE page_id = $1 ORDER BY taken_at", [pageId]);

/** A page "Plan" with "First draft" and "Keep this" written in it, and the version the page service keeps of that. */
async function planWithVersion(owner: Page): Promise<string> {
  const planId = await titledPage(owner, "Plan");
  await editor(owner).click();
  await type(owner, "First draft");
  await owner.keyboard.press("Enter");
  await type(owner, "Keep this");
  await saved(owner);
  // A page is compacted, and a version kept, when nobody has it open any more.
  await visit(owner, "/");
  await expect.poll(async () => (await keptOf(planId)).length, { timeout: 30_000 }).toBe(1);
  await visit(owner, `/p/${planId}`);
  await expect(editor(owner)).toContainText("Keep this", { timeout: 30_000 });
  return planId;
}

/** Puts the whole page's first line into other words, as its writer would. */
async function rewrite(page: Page, line: string, to: string) {
  await editor(page).locator("p", { hasText: line }).selectText();
  await type(page, to);
  await saved(page);
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a member restores an old version while another has the page open, and undoes it", async ({ browser }, info) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const planId = await planWithVersion(owner.page);
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await visit(owner.page, `/p/${planId}`);
    await (await openSidebar(mel.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(editor(mel.page)).toContainText("First draft", { timeout: 30_000 });
    await rewrite(mel.page, "First draft", "Second draft");
    await owner.page.getByLabel("Page title").fill("Plan B");
    await owner.page.getByLabel("Page title").press("Enter");
    await expect(sidebar(mel.page).getByRole("link", { name: "Plan B" })).toBeVisible({ timeout: 30_000 });
    await expect(editor(owner.page)).toContainText("Second draft", { timeout: 30_000 });

    await owner.page.getByRole("button", { name: "History" }).click();
    await expect(versions(owner.page)).toHaveCount(1);
    await expect(versions(owner.page)).toContainText("You");
    await versions(owner.page).getByRole("button").click();
    await expect(oldVersion(owner.page).locator(".since-changed")).toHaveText("First draft");
    await expect(oldVersion(owner.page).getByRole("status")).toContainText("Blocks since then: 1 changed.");
    await expect(oldVersion(owner.page)).toContainText("Titled “Plan”");
    await expect(editor(owner.page).first()).not.toBeVisible();
    await owner.page.screenshot({ path: info.outputPath("version.png") });

    await oldVersion(owner.page).getByRole("button", { name: "Restore this version" }).click();
    await expect(oldVersion(owner.page)).toHaveCount(0);
    // Mel sees it at once, in the editor they have open, and can go on writing.
    await expect(editor(mel.page)).toContainText("First draft", { timeout: 30_000 });
    await expect(editor(mel.page)).not.toContainText("Second draft");
    await expect(editor(owner.page)).toContainText("First draft");
    await expect(sidebar(mel.page).getByRole("link", { name: "Plan", exact: true })).toBeVisible({ timeout: 30_000 });
    await rewrite(mel.page, "Keep this", "Kept and changed");
    await expect(editor(owner.page)).toContainText("Kept and changed", { timeout: 30_000 });

    // The page as it was is a version now: restoring it undoes the restore.
    await expect(versions(owner.page)).toHaveCount(2);
    await expect(versions(owner.page).first()).toContainText("Before a version was restored");
    await expect(versions(owner.page).first()).toContainText("Mel");
    await versions(owner.page).first().getByRole("button").click();
    await expect(oldVersion(owner.page).locator(".since-changed")).toHaveText(["Second draft", "Keep this"]);
    await owner.page.screenshot({ path: info.outputPath("before-restore.png") });
    await oldVersion(owner.page).getByRole("button", { name: "Restore this version" }).click();
    await expect(editor(mel.page)).toContainText("Second draft", { timeout: 30_000 });
    // Kept with the restore as it's stored, which is just after everyone sees it.
    await expect.poll(async () => (await keptOf(planId)).map((v) => v.title), { timeout: 30_000 }).toEqual(["Plan", "Plan B", "Plan"]);
  });
});

test.describe("negative", () => {
  test("a guest who can only view or comment has no history, in the app or from the server", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    const planId = (await sidebar(owner.page).getByRole("link", { name: "Plan" }).getAttribute("href"))!.slice("/p/".length);
    await editor(owner.page).click();
    await type(owner.page, "Secret figures");
    await saved(owner.page);
    const dialog = await shareWithGus(owner.page, "comment");
    await dialog.getByRole("button", { name: "Done" }).click();
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await expect(editor(gus.page)).toContainText("Secret figures", { timeout: 30_000 });
    await expect(owner.page.getByRole("button", { name: "History" })).toBeVisible();
    await expect(gus.page.getByRole("button", { name: "History" })).toHaveCount(0);
    expect(await gus.page.evaluate(async (id) => (await fetch(`/api/pages/${id}/history`)).status, planId)).toBe(403);
    expect(await owner.page.evaluate(async (id) => (await fetch(`/api/pages/${id}/history`)).status, planId)).toBe(200);
  });
});

test.describe("edge cases", () => {
  test("a comment finds its text again when a version is restored, and the panel closes back to the comments", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWithVersion(owner.page);
    const comments = owner.page.getByRole("complementary", { name: "Comments", includeHidden: true });
    await editor(owner.page).locator("p", { hasText: "Keep this" }).selectText();
    await openComments(owner.page);
    await comments.getByRole("button", { name: "Comment", exact: true }).click();
    await comments.getByLabel("New comment on “Keep this”").fill("Why?");
    await comments.getByRole("button", { name: "Comment", exact: true }).last().click();
    await expect(editor(owner.page).locator(".comment-anchor")).toHaveText("Keep this");
    await closeComments(owner.page);
    await editor(owner.page).locator("p", { hasText: "Keep this" }).selectText();
    await owner.page.keyboard.press("Backspace");
    await owner.page.keyboard.press("Backspace");
    await saved(owner.page);
    await expect(editor(owner.page).locator(".comment-anchor")).toHaveCount(0);

    await owner.page.getByRole("button", { name: "History" }).click();
    await versions(owner.page).first().getByRole("button").click();
    await expect(oldVersion(owner.page).locator(".since-removed")).toHaveText("Keep this");
    await oldVersion(owner.page).getByRole("button", { name: "Restore this version" }).click();
    await expect(editor(owner.page).locator(".comment-anchor")).toHaveText("Keep this", { timeout: 30_000 });
    await history(owner.page).getByRole("button", { name: "Close" }).click();
    await expect(comments.getByRole("listitem", { name: "Thread on “Keep this”", includeHidden: true })).toContainText("Why?");
  });
});
