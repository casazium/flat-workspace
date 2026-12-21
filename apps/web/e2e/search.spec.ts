import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newWorkspace, saved, signIn, type, openSidebar } from "./helpers.ts";
import { ownerAndGuest, shareWithGus, sidebar, titledPage, visit } from "./sharing.ts";

/**
 * Search end to end (M1b PR 2; docs/design/m1b-workspace.md, "Search"): words typed into a page are found a few seconds
 * later and open at their block; a guest finds only what is shared with them; offline, titles still answer.
 */
test.afterEach(closeContexts);

const dialog = (page: Page) => page.getByRole("dialog", { name: "Search" });
const box = (page: Page) => dialog(page).getByRole("combobox", { name: "Search pages" });
const group = (page: Page, name: string) => dialog(page).getByRole("group", { name });
const openSearch = async (page: Page) => {
  await page.keyboard.press("ControlOrMeta+k");
  await expect(box(page)).toBeFocused();
};
/** Searches until the server's answer lists `title` under "In pages": the index is a few seconds behind the page. */
async function findInPages(page: Page, query: string, title: string) {
  await expect(async () => {
    await box(page).fill("");
    await box(page).fill(query);
    await expect(group(page, "In pages").getByRole("option", { name: new RegExp(title) })).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
}

test.describe("positive", () => {
  test("a member finds a page by words in it, from the editor's keys, and it opens at the block", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    const planId = await titledPage(ada.page, "Plan");
    await editor(ada.page).click();
    await type(ada.page, "An introduction");
    await ada.page.keyboard.press("Enter");
    await type(ada.page, "Budget review with the legal team");
    await saved(ada.page);
    await titledPage(ada.page, "Recipes");

    // From inside the editor: its keys don't take Ctrl+K or Cmd+K for themselves.
    await editor(ada.page).click();
    await openSearch(ada.page);
    await box(ada.page).fill("pla");
    await expect(group(ada.page, "Titles").getByRole("option")).toHaveText(["Plan"]);
    await findInPages(ada.page, "legal budget", "Plan");
    const found = group(ada.page, "In pages").getByRole("option", { name: /Plan/ });
    await expect(found.locator("mark")).toHaveText(["Budget", "legal"]);
    await found.click();
    await expect(dialog(ada.page)).toHaveCount(0);
    await expect(ada.page).toHaveURL(new RegExp(`/p/${planId}#block=`));
    await expect(ada.page.getByLabel("Page title")).toHaveValue("Plan");

    // The pages opened last, before anything is typed.
    await openSearch(ada.page);
    await expect(group(ada.page, "Recent").getByRole("option")).toHaveText(["Plan", "Recipes"]);
    await ada.page.keyboard.press("Escape");
    await expect(dialog(ada.page)).toHaveCount(0);
  });
});

test.describe("negative", () => {
  test("a guest finds the words of a page shared with them, and nothing of the rest", async ({ browser }) => {
    const { owner, gus } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await type(owner.page, "Shared roadmap milestones");
    await saved(owner.page);
    await (await shareWithGus(owner.page, "view")).getByRole("button", { name: "Done" }).click();
    await titledPage(owner.page, "Salaries");
    await editor(owner.page).click();
    await type(owner.page, "Confidential milestones and pay bands");
    await saved(owner.page);
    // Once the owner finds it, it's in the index: Gus not finding it below then means he may not.
    await openSearch(owner.page);
    await findInPages(owner.page, "confidential", "Salaries");
    await owner.page.keyboard.press("Escape");

    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toBeVisible({ timeout: 30_000 });
    await openSearch(gus.page);
    await findInPages(gus.page, "milestones", "Plan");
    await expect(group(gus.page, "In pages").getByRole("option")).toHaveCount(1);
    await box(gus.page).fill("confidential");
    await expect(dialog(gus.page).getByRole("status")).toHaveText("Nothing found.", { timeout: 10_000 });
  });
});

test.describe("edge cases", () => {
  test("on a phone it fills the screen, and offline it searches titles and says so", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await titledPage(ada.page, "Packing list");
    await ada.page.setViewportSize({ width: 375, height: 740 });
    await visit(ada.page, "/");
    await (await openSidebar(ada.page)).getByRole("button", { name: /^Search/ }).click();
    const box_ = await dialog(ada.page).boundingBox();
    expect(box_?.width).toBe(375);
    expect(box_?.height).toBe(740);
    await ada.context.setOffline(true);
    await box(ada.page).fill("pack");
    await expect(group(ada.page, "Titles").getByRole("option")).toHaveText(["Packing list"]);
    await expect(dialog(ada.page).getByRole("status")).toHaveText("Only titles were searched: you seem to be offline.", { timeout: 10_000 });
    await ada.context.setOffline(false);
  });
});
