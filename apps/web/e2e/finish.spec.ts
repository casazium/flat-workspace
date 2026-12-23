import { expect, test, type Page } from "@playwright/test";
import { pageLinks } from "./databases.ts";
import { closeComments, closeContexts, editor, needsAnotherLoad, newWorkspace, openComments, openScreen, openSidebar, pageAction, phone, saved, signIn, startNew, type } from "./helpers.ts";
import { titledPage } from "./sharing.ts";

/** The last of the interface's polish (decision 0131): the trash as a screen, comments that keep out of the way, tab titles. */
test.afterEach(closeContexts);

const trash = (page: Page) => page.getByRole("list", { name: "Pages in the trash" }).getByRole("listitem");
const openTrash = async (page: Page) => (await openSidebar(page)).getByRole("link", { name: "Trash" }).click();

/** Starts a thread on the page's one paragraph. */
async function commentOn(page: Page, text: string, words: string) {
  await editor(page).locator("p", { hasText: text }).selectText();
  const panel = await openComments(page);
  await panel.getByRole("button", { name: "Comment", exact: true }).click();
  await panel.getByLabel(`New comment on “${text}”`).fill(words);
  await panel.getByRole("button", { name: "Comment", exact: true }).last().click();
  await expect(panel.getByRole("listitem", { name: `Thread on “${text}”` })).toContainText(words);
}

test.describe("positive", () => {
  test("a page and what's inside it are one line in the trash, and come back together", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    // Something stays, or the workspace would start again at its templates.
    await titledPage(page, "Home");
    await titledPage(page, "Plan");
    const nav = await openSidebar(page);
    // On a computer the button shows once the pointer is on the page's line.
    await nav.getByRole("link", { name: "Plan", exact: true }).hover();
    await nav.getByRole("button", { name: "New page inside Plan" }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("");
    await page.getByLabel("Page title").fill("Budget");
    await page.getByLabel("Page title").press("Enter");
    await (await openSidebar(page)).getByRole("link", { name: "Plan" }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Plan");
    await pageAction(page, "Move to trash");
    await openTrash(page);
    await expect(page).toHaveURL(/\/trash$/);
    await expect(trash(page)).toHaveCount(1);
    await expect(trash(page)).toContainText("With 1 page inside");
    await page.getByRole("button", { name: "Restore Plan" }).click();
    await expect(page.getByText("The trash is empty.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Trash" })).toBeFocused();
    await page.getByRole("status").getByRole("link", { name: "Open it" }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Plan");
    await openSidebar(page);
    await expect(pageLinks(page)).toHaveText(["Home", "Plan", "Budget"]);
  });

  test("a page without comments has the whole width; one with open comments opens with them beside the text", async ({ browser }) => {
    test.skip(phone(), "On a phone they are a sheet, opened only when asked for (phone.spec.ts)");
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Plan");
    await editor(page).click();
    await type(page, "Launch on Monday");
    await saved(page);
    const panel = page.getByRole("complementary", { name: "Comments" });
    await expect(panel).toBeHidden();
    const alone = (await page.locator(".page-text").boundingBox())!;
    await commentOn(page, "Launch on Monday", "Or Tuesday?");
    const [text, beside] = [(await page.locator(".page-text").boundingBox())!, (await panel.boundingBox())!];
    expect(beside.x).toBeGreaterThanOrEqual(text.x + text.width);
    expect(alone.x + alone.width / 2).toBeGreaterThan(text.x + text.width / 2);
    await titledPage(page, "Other");
    await expect(panel).toBeHidden();
    await (await openSidebar(page)).getByRole("link", { name: "Plan" }).click();
    await expect(panel).toBeVisible();
    await page.getByRole("button", { name: "Comments, 1 open" }).click();
    await expect(panel).toBeHidden();
  });

  test("the tab names what is open", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Plan");
    await expect(page).toHaveTitle("Plan · Decklepad");
    await openTrash(page);
    await expect(page).toHaveTitle("Trash · Decklepad");
    await page.goBack();
    await expect(page).toHaveTitle("Plan · Decklepad");
    await openScreen(page, "Import");
    await expect(page).toHaveTitle("Import · Decklepad");
    await page.goto("/pricing");
    await expect(page).toHaveTitle("Pricing · Decklepad");
  });
});

test.describe("negative", () => {
  test("a Private page's title is never in the tab", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await startNew(page, "New private page");
    await page.getByLabel("Page title").fill("Leaving in May");
    await page.getByLabel("Page title").press("Enter");
    await expect((await openSidebar(page)).getByRole("link", { name: "Leaving in May" })).toBeVisible();
    await expect(page).toHaveTitle("Private page · Decklepad");
  });
});

test.describe("edge cases", () => {
  test("pages trashed one after another come back one at a time, by the keyboard", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    // Something stays, or the workspace would start again at its templates.
    await titledPage(page, "Home");
    for (const title of ["First", "Second"]) {
      await titledPage(page, title);
      // Past the moment in which a second press is taken for a double one (decision 0124).
      await page.waitForTimeout(1_000);
      await pageAction(page, "Move to trash");
      await expect(page.locator(".trashed-notice")).toContainText(title);
    }
    await openTrash(page);
    // The last one moved is first.
    await expect(trash(page).locator("strong")).toHaveText(["Second", "First"]);
    await page.getByRole("button", { name: "Restore Second" }).press("Enter");
    await expect(page.getByRole("button", { name: "Restore First" })).toBeFocused();
    await expect(trash(page)).toHaveCount(1);
  });

  test("the trash opens from its address, as after a reload", async ({ browser }) => {
    needsAnotherLoad();
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    // Something stays, or the workspace would start again at its templates.
    await titledPage(page, "Home");
    await titledPage(page, "Plan");
    await pageAction(page, "Move to trash");
    await openTrash(page);
    await expect(trash(page)).toHaveCount(1);
    await page.goto("/trash");
    await expect(trash(page).locator("strong")).toHaveText(["Plan"], { timeout: 45_000 });
    await expect(page).toHaveTitle("Trash · Decklepad");
  });

  test("a reply is written behind its button, and Escape leaves it unsent", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Plan");
    await editor(page).click();
    await type(page, "Launch on Monday");
    await saved(page);
    await commentOn(page, "Launch on Monday", "Or Tuesday?");
    const panel = page.getByRole("complementary", { name: "Comments" });
    const reply = panel.getByRole("button", { name: "Reply" });
    await expect(panel.getByRole("textbox")).toHaveCount(0);
    await reply.press("Enter");
    await expect(panel.getByLabel("Reply")).toBeFocused();
    await page.keyboard.type("Never mind");
    await page.keyboard.press("Escape");
    await expect(panel.getByRole("textbox")).toHaveCount(0);
    await expect(reply).toBeFocused();
    await expect(panel.getByText("Never mind")).toHaveCount(0);
    await closeComments(page);
  });
});
