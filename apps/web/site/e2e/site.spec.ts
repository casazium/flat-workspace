import { expect, test, type Page } from "@playwright/test";
import { CHECK_CSP } from "../../src/check/csp.ts";

/**
 * The public site as it's built and served (decision 0141), at a desktop's and a phone's size: it asks for nothing
 * outside its own origin, holds none of the app, and its two demonstrations work.
 */
const phone = () => test.info().project.name.endsWith("-phone");
/** Opens the page, keeping what went wrong and every address it asked for. */
async function open(page: Page) {
  const wrong: string[] = [];
  const asked: string[] = [];
  page.on("console", (m) => void (["error", "warning"].includes(m.type()) && !m.text().includes("frame-ancestors") && wrong.push(m.text())));
  page.on("pageerror", (e) => void wrong.push(e.message));
  page.on("request", (r) => void asked.push(r.url()));
  page.on("response", (r) => void (r.status() >= 400 && !r.url().endsWith("/favicon.ico") && wrong.push(`${r.status()} ${r.url()}`)));
  const response = await page.goto("/");
  await page.waitForLoadState("networkidle");
  return { wrong, asked, response: response! };
}

test.describe("positive", () => {
  test("opens with its own font and pictures, asking no other site for anything", async ({ page, baseURL }) => {
    const { wrong, asked, response } = await open(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("The whole project, with everyone in it.");
    expect(response.headers()["content-security-policy"]).toBe(CHECK_CSP);
    expect(asked.length).toBeGreaterThan(4);
    expect(asked.filter((url) => new URL(url).origin !== new URL(baseURL!).origin)).toEqual([]);
    expect(wrong).toEqual([]);
    expect(await page.evaluate(() => document.fonts.check("700 20px Figtree"))).toBe(true);
    await page.locator(".shot-board").scrollIntoViewIfNeeded();
    for (const image of await page.locator("img").all()) await expect.poll(() => image.evaluate((e: HTMLImageElement) => e.complete && e.naturalWidth > 0)).toBe(true);
  });

  test("the price follows the slider by keyboard", async ({ page }) => {
    await open(page);
    const slider = page.getByRole("slider", { name: "People on your team" });
    await slider.focus();
    await page.keyboard.press("End");
    await expect(page.getByTestId("price")).toHaveText("$249");
    await page.keyboard.press("Home");
    await expect(page.getByTestId("price")).toHaveText("$0");
    await expect(page.getByTestId("plan")).toHaveText("a month on Free, for just you");
  });

  test("Apply puts the proposal on the page", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByTestId("demo-page").getByRole("heading", { name: "Next steps" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Start again" })).toBeFocused();
  });
});

test.describe("negative", () => {
  test("a script on the page can't send anything, and it stores nothing", async ({ page, context }) => {
    await open(page);
    expect(await page.evaluate(() => fetch("/", { method: "POST", body: "x" }).then(() => "sent", () => "blocked"))).toBe("blocked");
    expect(await context.cookies()).toEqual([]);
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, navigator.serviceWorker?.controller ?? null])).toEqual([0, 0, null]);
  });

  test("holds none of the app: no editor, sync or database code", async ({ page }) => {
    const { asked } = await open(page);
    const scripts = asked.filter((url) => url.endsWith(".js"));
    expect(scripts).toHaveLength(1);
    const code = await (await page.request.get(scripts[0]!)).text();
    expect(code).not.toMatch(/ProseMirror|powersync|hocuspocus|tiptap/i);
  });
});

test.describe("edge cases", () => {
  test("never scrolls sideways, from the narrowest phone to a wide screen", async ({ page }) => {
    await open(page);
    for (const width of phone() ? [320, 375, 430] : [641, 768, 1024, 1440, 2200]) {
      await page.setViewportSize({ width, height: 800 });
      const past = await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => !e.matches(".skip, .skip *") && e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((e) => e.className || e.tagName));
      expect(past, `at ${width} px`).toEqual([]);
    }
  });

  test("leaves no plan on a row by itself, unless each is", async ({ page }) => {
    await open(page);
    for (const [width, rows] of phone() ? [[375, 4]] as const : [[700, 2], [1000, 2], [1100, 1], [1440, 1]] as const) {
      await page.setViewportSize({ width, height: 800 });
      const tops = await page.getByRole("article").evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().top)));
      expect(new Set(tops).size, `at ${width} px`).toBe(rows);
    }
  });

  test("what's pressed is big enough for a finger, and what's typed into doesn't make a phone zoom", async ({ page }) => {
    await open(page);
    for (const control of await page.locator("a.button, button, input").all()) {
      const box = (await control.boundingBox())!;
      expect(box.height, await control.evaluate((e) => e.outerHTML.slice(0, 80))).toBeGreaterThanOrEqual(44);
    }
    expect(await page.getByRole("textbox").evaluate((e) => Number.parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
  });

  test("reads in full without its script", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, ...(baseURL === undefined ? {} : { baseURL }) });
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByTestId("price")).toHaveText("$99");
    await expect(page.getByRole("article")).toHaveCount(4);
    await context.close();
  });
});
