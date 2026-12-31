import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, madePage, newWorkspace, openScreen, openSettings, openSidebar, openWorkspaceMenu, pageActions, phone, saved, signIn, startNew, type } from "./helpers.ts";
import { titledPage } from "./sharing.ts";

/** Finding things in the workspace: its menus, Settings, and where a page is (decision 0128). */

test.afterEach(closeContexts);

const SCREENS = [
  ["Members", /^Members of/],
  ["Billing", /^Billing for/],
  ["AI", /^AI$/],
  ["Shared links", /^Links in/],
  ["Import", /^Import$/],
  ["Export", /^Export$/],
  ["This device", /^This device$/],
  ["Connected AI tools", /^Connected AI tools$/],
  ["General", /^General$/],
] as const;
const path = (page: Page) => page.getByRole("navigation", { name: "Where this page is" });
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** A page inside the open one's place in the list. */
async function pageInside(page: Page, parent: string, title: string): Promise<void> {
  const nav = await openSidebar(page);
  await nav.getByRole("link", { name: parent, exact: true }).hover();
  await nav.getByRole("button", { name: `New page inside ${parent}` }).click();
  await madePage(page);
  await expect(page.getByLabel("Page title")).toHaveValue("");
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
}

test.describe("positive", () => {
  test("an owner goes from a page to Settings, through every screen, and back to the page", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Olu");
    await titledPage(page, "Plan");
    const settings = await openSettings(page);
    await expect(settings.getByRole("link")).toHaveText(["General", ...SCREENS.slice(0, -1).map(([name]) => name)]);
    for (const [name, heading] of SCREENS) {
      if (phone() && !(await settings.isVisible())) await page.getByRole("main").getByRole("link", { name: "Settings", exact: true }).click();
      await settings.getByRole("link", { name, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
      expect(await sideways(page), name).toBe(0);
      if (await settings.isVisible()) await expect(settings.getByRole("link", { name, exact: true })).toHaveAttribute("aria-current", "page");
    }
    await (await openSidebar(page)).getByRole("link", { name: "Plan", exact: true }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Plan");
    await expect(settings).toHaveCount(0);
  });

  test("the workspace's menu is worked with the keyboard alone, to Members and back out", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Olu");
    await titledPage(page, "Plan");
    const button = (await openSidebar(page)).locator(".workspace-menu");
    await button.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menuitem", { name: "Settings" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(button).toBeFocused();
    if (phone()) await expect(page.getByRole("navigation", { name: "Pages" })).toHaveClass(/\bopen\b/);
    await page.keyboard.press("Enter");
    await page.keyboard.press("i");
    await expect(page.getByRole("menuitem", { name: "Invite people" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name: /^Members of/ })).toBeVisible();
  });

  test("a page says where it is, with a way up to each page it's in", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Handbook");
    await pageInside(page, "Handbook", "Travel");
    await pageInside(page, "Travel", "Trains");
    await expect(path(page).getByRole("link")).toHaveText(["Handbook", "Travel"]);
    for (const name of ["Handbook", "Travel"]) await expect(path(page).getByRole("link", { name })).toBeInViewport({ ratio: 1 });
    expect(await sideways(page)).toBe(0);
    await path(page).getByRole("link", { name: "Travel" }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Travel");
    await expect(path(page).getByRole("link")).toHaveText(["Handbook"]);
  });
});

test.describe("negative", () => {
  test("a member is offered no owner's screens, and the workspace can't be deleted from General", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Mel");
    await expect((await openSettings(page)).getByRole("link")).toHaveText(["General", "AI", "Import", "Export", "This device", "Connected AI tools"]);
    await expect(page.getByText("You're a member")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Delete/ })).toHaveCount(0);
    await expect((await openWorkspaceMenu(page)).getByRole("menuitem")).toHaveText(["Settings", "New workspace…", "Sign out"]);
  });

  test("the second click of a double-click on a menu's item presses nothing under it", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Plan");
    await (await openSidebar(page)).getByRole("button", { name: "New", exact: true }).click();
    // Over the page list: the second click would open a page there.
    await page.getByRole("menuitem", { name: "New page" }).dblclick({ delay: 40 });
    await madePage(page);
    await expect(page.getByLabel("Page title")).toHaveValue("");
    await expect(page.getByRole("navigation", { name: "Pages" }).locator('a[href^="/p/"]')).toHaveCount(2);
  });
});

test.describe("edge cases", () => {
  test("every screen fits a phone whose letters are wider", async ({ browser }) => {
    test.skip(!phone(), "a phone's width");
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Olu");
    await titledPage(page, "Plan");
    // Buttons and dropdowns don't take spacing from the page, so it's set on everything.
    await page.addStyleTag({ content: "main * { letter-spacing: 1.5px !important }" });
    const settings = await openSettings(page);
    for (const [name, heading] of SCREENS) {
      if (!(await settings.isVisible())) await page.getByRole("main").getByRole("link", { name: "Settings", exact: true }).click();
      await settings.getByRole("link", { name, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
      if (name === "AI") await expect(page.getByLabel("Model").first()).toBeVisible();
      expect(await sideways(page), name).toBe(0);
    }
  });

  test("in every width of window, and beside chat, the line over a page keeps its parts apart and inside the page", async ({ browser }) => {
    test.skip(phone(), "the widths are set here");
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Olu");
    await titledPage(page, "A handbook with a rather long name of its own");
    const apart = async (widths: number[]) => {
      for (const width of widths) {
        await page.setViewportSize({ width, height: 800 });
        const at = await page.evaluate(() => {
          const box = (e: Element) => (({ left, right, top, bottom }) => ({ left, right, top, bottom }))(e.getBoundingClientRect());
          const main = document.querySelector(".main")!;
          return {
            main: box(main).right,
            // The names themselves too, which could be drawn past the path's own box.
            parts: [...document.querySelectorAll(".page-view > header .path, .page-view > header .path li, .page-view > header .save-state, .page-view > header .actions > *")].map((e) => ({ what: e.className || e.tagName, path: e.closest(".path") !== null, ...box(e) })),
          };
        });
        for (const p of at.parts) expect(p.right, `${width}: ${p.what}`).toBeLessThanOrEqual(at.main);
        const others = at.parts.filter((p) => !p.path);
        expect(others.length).toBeGreaterThan(3);
        for (const p of at.parts) for (const o of others) if (p !== o) expect(p.right <= o.left || o.right <= p.left || p.bottom <= o.top || o.bottom <= p.top, `${width}: ${p.what} and ${o.what}`).toBe(true);
      }
    };
    const beside = [1280, 1001, 1000, 900, 721];
    await saved(page);
    await apart([...beside, 720, 375, 360, 320]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await pageInside(page, "A handbook with a rather long name of its own", "Another long name for the page inside it");
    await pageInside(page, "Another long name for the page inside it", "Trains");
    await saved(page);
    await apart([...beside, 720, 375, 360, 320]);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Chat" }).click();
    await expect(page.getByRole("complementary", { name: "Chat" })).toBeVisible();
    await apart(beside);
  });

  test("a double-click on a menu's button leaves it open", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await (await openSidebar(page)).locator(".workspace-menu").dblclick({ delay: 40 });
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
  });

  test("Settings opened at any address by itself shows that screen, on a phone without the page list over it", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Olu");
    for (const [at, heading] of [
      ["/plan", /^Billing for/],
      ["/settings", /^General$/],
    ] as const) {
      await page.evaluate((to) => {
        history.pushState(null, "", to);
        dispatchEvent(new PopStateEvent("popstate"));
      }, at);
      await expect(page.getByRole("heading", { level: 1, name: heading })).toBeInViewport();
      if (phone()) await expect(page.getByRole("navigation", { name: "Pages" })).not.toHaveClass(/\bopen\b/);
    }
  });

  test("on a phone, the way back to the list and the link come from take the keyboard in turn", async ({ browser }) => {
    test.skip(!phone(), "the list stays beside the screen there");
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Olu");
    await titledPage(page, "Plan");
    const settings = await openSettings(page);
    await settings.getByRole("link", { name: "Export" }).press("Enter");
    const back = page.getByRole("main").getByRole("link", { name: "Settings", exact: true });
    await expect(back).toBeFocused();
    await back.press("Enter");
    await expect(settings.getByRole("link", { name: "Export" })).toBeFocused();
  });

  test("a menu near the window's edge stays inside it, and scrolls where the window is short", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Plan");
    const { width } = page.viewportSize()!;
    await page.setViewportSize({ width, height: 200 });
    await pageActions(page).click();
    const box = (await page.getByRole("menu").boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(200);
    await page.keyboard.press("End");
    await expect(page.getByRole("menuitem", { name: "Move to trash" })).toBeInViewport({ ratio: 1 });
  });

  test("the saved state is said over the title, and following a link in Settings loses no words", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await startNew(page, "New page");
    await madePage(page);
    await editor(page).click();
    await type(page, "Kept words");
    await saved(page);
    const [state, title] = [(await page.locator(".save-state").boundingBox())!, (await page.getByLabel("Page title").boundingBox())!];
    expect(state.y + state.height).toBeLessThanOrEqual(title.y + 1);
    await openScreen(page, "Export");
    await expect(page.getByRole("heading", { level: 1, name: "Export" })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1, name: "General" })).toBeVisible();
    await page.goBack();
    await expect(editor(page)).toContainText("Kept words", { timeout: 30_000 });
  });

  test("beside chat, every screen of Settings fits in every width of window, and an invite link can be made", async ({ browser }) => {
    test.skip(phone(), "chat is a sheet over the screen there");
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Olu");
    await titledPage(page, "Plan");
    const settings = await openSettings(page);
    await page.getByRole("button", { name: "Chat" }).click();
    await expect(page.getByRole("complementary", { name: "Chat" })).toBeVisible();
    const main = page.getByRole("main");
    for (const [name, heading] of SCREENS) {
      await settings.getByRole("link", { name, exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
      if (name === "AI") await expect(page.getByLabel("Model").first()).toBeVisible();
      for (const width of [1600, 1401, 1400, 1280, 1024, 1000, 861, 860, 768, 721]) {
        await page.setViewportSize({ width, height: 800 });
        // What is drawn past the screen's edge goes under chat, where it can't be pressed.
        const at = await main.evaluate((e) => {
          const { paddingLeft, paddingRight } = getComputedStyle(e);
          return { over: e.scrollWidth - e.clientWidth, room: e.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight), screen: e.querySelector(".settings-screen")!.clientWidth };
        });
        expect(at.over, `${name} at ${width}`).toBe(0);
        // All the room there is, or enough beside the list.
        expect(at.screen >= 360 || at.screen >= at.room - 1, `${name} at ${width}: ${at.screen} of ${at.room}`).toBe(true);
      }
    }
    await page.setViewportSize({ width: 1024, height: 800 });
    await settings.getByRole("link", { name: "Members", exact: true }).click();
    await expect(page.getByRole("button", { name: "Make an invite link" })).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "Make an invite link" }).click();
    await expect(page.getByLabel("Invite link")).toBeVisible();
    for (const width of [1024, 768, 721]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await main.evaluate((e) => e.scrollWidth - e.clientWidth), `the link at ${width}`).toBe(0);
    }
  });
});
