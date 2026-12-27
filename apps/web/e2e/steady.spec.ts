import { expect, test, type Page } from "@playwright/test";
import { closeContexts, newWorkspace, openSidebar, signIn } from "./helpers.ts";

/**
 * The page list doesn't move under a press as a workspace opens (decision 0165). Chat's row stands over "New", and comes
 * once the server has said whether there's AI: these make that answer late, or have it come during a press.
 */
test.afterEach(closeContexts);

const ON = { available: true, reason: null, where: null, privateAsked: false, privateAllowed: false, mcpEnabled: false };
type Answer = { after: number; status: object };
/**
 * Answers the page's questions about AI, from the next time it opens. In the page itself: in WebKit the service worker
 * asks for it, where a route of Playwright's isn't used.
 */
async function answering(page: Page, answer: Answer): Promise<void> {
  await page.addInitScript((first) => {
    const w = window as unknown as { answer: Answer; asked: number };
    w.answer = first;
    w.asked = 0;
    const real = window.fetch;
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname !== "/api/ai") return real(input, init);
      w.asked++;
      const { after, status } = w.answer;
      await new Promise((done) => setTimeout(done, after));
      return new Response(JSON.stringify(status), { headers: { "content-type": "application/json" } });
    };
  }, answer);
}
const newButton = async (page: Page) => (await openSidebar(page)).getByRole("button", { name: "New", exact: true });
const chat = (page: Page) => page.getByRole("button", { name: "Chat", exact: true });

test.describe("positive", () => {
  test("New is where it stays from when it's first shown, though Chat's row over it is told of late", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await answering(ada.page, { after: 250, status: ON });
    // Every place it has while the workspace opens again, frame by frame.
    await ada.page.evaluate(() => sessionStorage.setItem("watch", "1"));
    await ada.page.addInitScript(() => {
      if (sessionStorage.getItem("watch") === null) return;
      const w = window as unknown as { places: number[] };
      w.places = [];
      const look = () => {
        const button = document.querySelector(".pages-heading button");
        const top = button === null ? null : Math.round(button.getBoundingClientRect().top);
        if (top !== null && w.places.at(-1) !== top) w.places.push(top);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await ada.page.goto("/");
    await expect(chat(ada.page)).toBeAttached();
    await expect(ada.page.locator(".pages-heading button")).toBeAttached();
    await ada.page.waitForTimeout(300);
    expect(await ada.page.evaluate(() => (window as unknown as { places: number[] }).places)).toHaveLength(1);
  });
});

test.describe("negative", () => {
  test("where the server never says, New is there all the same", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await answering(ada.page, { after: 60_000, status: ON });
    await ada.page.goto("/");
    await (await newButton(ada.page)).click();
    await expect(ada.page.getByRole("menu").getByRole("menuitem", { name: "New page" })).toBeVisible();
    await expect(chat(ada.page)).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a row that comes while New is pressed waits for the click, which opens its menu", async ({ browser }) => {
    const { invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await answering(ada.page, { after: 0, status: { ...ON, available: false, reason: "off" } });
    await ada.page.goto("/");
    const button = await newButton(ada.page);
    await expect(button).toBeVisible();
    await expect(chat(ada.page)).toHaveCount(0);
    const at = (await button.boundingBox())!;
    // Its top edge, which a row over it would leave to the list.
    await ada.page.mouse.move(at.x + at.width / 2, at.y + 3);
    await ada.page.mouse.down();
    await ada.page.evaluate((status) => {
      const w = window as unknown as { answer: Answer; asked: number };
      w.asked = 0;
      w.answer = { after: 0, status };
      window.dispatchEvent(new Event("online"));
    }, ON);
    await expect.poll(() => ada.page.evaluate(() => (window as unknown as { asked: number }).asked)).toBe(1);
    await ada.page.waitForTimeout(150);
    await ada.page.mouse.up();
    await expect(ada.page.getByRole("menu").getByRole("menuitem", { name: "New page" })).toBeVisible();
    await expect(chat(ada.page)).toBeVisible();
  });
});
