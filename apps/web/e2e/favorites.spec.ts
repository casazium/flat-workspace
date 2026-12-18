import { expect, test, type Page } from "@playwright/test";
import { closeContexts, newContext, newWorkspace, signIn, signInWithCode, openSidebar, phone as atPhoneSize, webkit } from "./helpers.ts";
import { ownerAndGuest, query, shareWithGus, sidebar, titledPage, visit } from "./sharing.ts";

/**
 * Favorites end to end (M1b PR 1): starring and ordering pages reaches the person's other device and nobody else; a
 * guest who loses a page loses its star; and stars made offline are sent later.
 */
test.afterEach(closeContexts);

const list = (page: Page) => page.getByRole("region", { name: "Favorites" });
const star = (page: Page) => page.getByRole("button", { name: "Favorite", exact: true });
const inList = (page: Page, ...titles: string[]) => expect(list(page).getByRole("link")).toHaveText(titles, { timeout: 30_000 });
const stored = async (workspaceId: string) =>
  (await query<{ title: string }>("SELECT p.title FROM app.favorite f JOIN app.page p ON p.id = f.page_id WHERE f.workspace_id = $1 ORDER BY f.sort_key, f.page_id", [workspaceId])).map((r) => r.title);

test.describe("positive", () => {
  test("a person's favorites and their order follow them to another device, and nobody else sees them", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    const cy = await signIn(browser, invite, "Cy");
    const ids: string[] = [];
    for (const title of ["Alpha", "Beta", "Gamma"]) {
      ids.push(await titledPage(ada.page, title));
      await star(ada.page).click();
      await expect(star(ada.page)).toHaveAttribute("aria-pressed", "true");
    }
    await inList(ada.page, "Alpha", "Beta", "Gamma");

    const phone = await (await newContext(browser)).newPage();
    await phone.goto("/");
    await signInWithCode(phone, ada.email);
    await inList(phone, "Alpha", "Beta", "Gamma");
    await openSidebar(ada.page);
    await list(ada.page).getByRole("button", { name: "Edit favorites" }).click();
    // In WebKit at a phone's size a tap leaves no button focused, as on iOS, so nothing is there to keep focus for the
    // Enter below; there it's done as a keyboard would, from the button focused.
    const up = list(ada.page).getByRole("button", { name: "Move Gamma up" });
    if (atPhoneSize() && webkit()) await up.press("Enter");
    else await up.click();
    await expect(list(ada.page).getByRole("button", { name: "Move Gamma up" })).toBeFocused();
    await ada.page.keyboard.press("Enter");
    await inList(ada.page, "Gamma", "Alpha", "Beta");
    await inList(phone, "Gamma", "Alpha", "Beta");
    await openSidebar(phone);
    await list(phone).getByRole("link", { name: "Alpha" }).click();
    await expect(phone.getByLabel("Page title")).toHaveValue("Alpha");
    await star(phone).click();
    await inList(ada.page, "Gamma", "Beta");
    await expect.poll(() => stored(workspaceId)).toEqual(["Gamma", "Beta"]);

    // Cy has the pages, and none of the stars.
    await visit(cy.page, `/p/${ids[1]}`);
    await expect(star(cy.page)).toHaveAttribute("aria-pressed", "false");
    await expect(list(cy.page)).toHaveCount(0);
  });
});

test.describe("negative", () => {
  test("a guest who loses a page loses it from their favorites, and it isn't back when it's shared again", async ({ browser }) => {
    const { workspaceId, owner, gus, planId } = await ownerAndGuest(browser);
    const dialog = await shareWithGus(owner.page, "view");
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
    await star(gus.page).click();
    await inList(gus.page, "Plan");
    await expect.poll(() => stored(workspaceId)).toEqual(["Plan"]);
    await dialog.getByRole("button", { name: /^Stop sharing/ }).click();
    await expect(list(gus.page)).toHaveCount(0, { timeout: 30_000 });
    expect(await stored(workspaceId)).toEqual([]);
    await shareWithGus(owner.page, "view");
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toBeVisible({ timeout: 30_000 });
    await visit(gus.page, `/p/${planId}`);
    await expect(star(gus.page)).toHaveAttribute("aria-pressed", "false");
  });
});

test.describe("edge cases", () => {
  test("a star made offline shows at once, survives opening the app again offline, waits on the device's screen, and is sent later", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't run service workers");
    const { workspaceId, invite } = newWorkspace(true);
    const { context, page } = await signIn(browser, invite, "Ada");
    // The seeded Welcome page only ever arrives from the server, so once it is listed the device holds the first sync,
    // the workspace's own rows included, which is what opening offline needs (a CI run went offline before that).
    await expect(sidebar(page).getByRole("link", { name: /Welcome/ })).toHaveCount(1, { timeout: 30_000 });
    await titledPage(page, "Alpha");
    await expect.poll(() => query("SELECT 1 FROM app.page WHERE workspace_id = $1 AND title = 'Alpha'", [workspaceId])).toHaveLength(1);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("note")).toHaveText("Offline: showing the pages saved on this device.");
    await star(page).click();
    await inList(page, "Alpha");
    await (await openSidebar(page)).getByRole("link", { name: "This device" }).click();
    await expect(page.getByRole("region", { name: "This device" }).getByRole("listitem")).toHaveText(["Adding “Alpha” to Favorites"]);
    expect(await stored(workspaceId)).toEqual([]);
    await context.setOffline(false);
    await expect.poll(() => stored(workspaceId), { timeout: 60_000 }).toEqual(["Alpha"]);
    await expect(page.getByRole("region", { name: "This device" })).toContainText("every change you made here has reached the server");
  });
});
