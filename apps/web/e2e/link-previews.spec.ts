import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newPage, newWorkspace, saved, signIn } from "./helpers.ts";
import { ownerAndGuest, query, shareWithGus, visit } from "./sharing.ts";

/**
 * Link cards' titles end to end (M1b PR 3; docs/design/m1b-workspace.md, "Link previews"): making a card asks the server
 * once, counted for the person; a card without a title can ask again; a pasted link offers to become a card; a reader
 * who can't edit is offered nothing. The test server reaches no outside site, so every answer here is "no title": the
 * fetcher's own tests (apps/server/src/previews) cover the titles.
 */
test.afterEach(closeContexts);

// `.invalid` names never resolve (RFC 6761), so the server's answer is "no title", after its usual 5 seconds.
const ADDRESS = "https://title.invalid/post";
const asked = async (email: string) =>
  Number(
    (await query<{ n: string }>(`SELECT count(*) AS n FROM app.link_preview_request r JOIN auth."user" u ON u.id = r.user_id WHERE u.email = $1`, [email]))[0]!.n,
  );
async function cardFromMenu(page: Page, url: string) {
  await editor(page).click();
  await page.keyboard.type("/card");
  await page.keyboard.press("Enter");
  await page.getByLabel("Link").fill(url);
  await page.getByRole("button", { name: "Add link card" }).click();
}
/** Pastes `text` as plain text where the cursor is, as the clipboard would. */
const paste = (page: Page, text: string) =>
  editor(page).evaluate((dom, value) => {
    const data = new DataTransfer();
    data.setData("text/plain", value);
    // Set on the event itself: not every browser takes clipboardData in ClipboardEvent's constructor.
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    dom.dispatchEvent(event);
  }, text);

test.describe("positive", () => {
  test("a card made from the menu asks once and keeps its address without a title; its button asks again", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await newPage(ada.page);
    await cardFromMenu(ada.page, ADDRESS);
    const card = editor(ada.page).locator('[data-type="link-card"]');
    await expect(card.locator("strong")).toHaveText("title.invalid");
    await expect(card.locator(".link-card span")).toHaveText(ADDRESS);
    await saved(ada.page);
    await expect.poll(() => asked(ada.email), { timeout: 15_000 }).toBe(1);

    // Clicked while the first ask is still out (it answers at 5 seconds): it waits for that answer, asking nothing new.
    const ask = card.getByRole("button", { name: "Get title" });
    await expect(ask).toBeVisible();
    await ask.click();
    const again = card.getByRole("button", { name: "No title found. Try again" });
    await expect(again).toBeVisible({ timeout: 15_000 });
    expect(await asked(ada.email)).toBe(1);
    // Asking again is a request of its own.
    await again.click();
    await expect(card.getByRole("button", { name: "Getting title…" })).toBeVisible();
    await expect(again).toBeVisible({ timeout: 15_000 });
    expect(await asked(ada.email)).toBe(2);
    await expect(card.locator("strong")).toHaveText("title.invalid");
  });

  test("a pasted link stays a link, with an offer to show it as a card", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await newPage(ada.page);
    await editor(ada.page).click();
    await paste(ada.page, ADDRESS);
    await expect(editor(ada.page).locator(`a[href="${ADDRESS}"]`)).toHaveText(ADDRESS);
    await ada.page.getByRole("button", { name: "Show as card" }).click();
    await expect(editor(ada.page).locator('[data-type="link-card"] strong')).toHaveText("title.invalid");
    await expect(ada.page.getByRole("button", { name: "Show as card" })).toHaveCount(0);
    await expect.poll(() => asked(ada.email), { timeout: 15_000 }).toBe(1);
  });
});

test.describe("negative", () => {
  test("a guest who can only read the page is offered no Get title, and asks nothing", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await cardFromMenu(owner.page, ADDRESS);
    await saved(owner.page);
    await shareWithGus(owner.page, "view");
    await visit(gus.page, `/p/${planId}`);
    const card = editor(gus.page).locator('[data-type="link-card"]');
    await expect(card.locator("strong")).toHaveText("title.invalid");
    await expect(card.locator(".link-card-ask")).toBeHidden();
    expect(await asked(gus.email)).toBe(0);
  });
});

test.describe("edge cases", () => {
  test("the offer goes on the next key, leaving the link as it was", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await newPage(ada.page);
    await editor(ada.page).click();
    await paste(ada.page, ADDRESS);
    await expect(ada.page.getByRole("button", { name: "Show as card" })).toBeVisible();
    await ada.page.keyboard.press("ArrowLeft");
    await expect(ada.page.getByRole("button", { name: "Show as card" })).toHaveCount(0);
    await expect(editor(ada.page).locator('[data-type="link-card"]')).toHaveCount(0);
    await saved(ada.page);
    expect(await asked(ada.email)).toBe(0);
  });
});
