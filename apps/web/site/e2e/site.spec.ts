import { expect, test, type Page } from "@playwright/test";
import { CHECK_CSP } from "../../src/check/csp.ts";

/**
 * The public site as it's built and served (decisions 0141 and 0150), at a desktop's and a phone's size: it asks for
 * nothing outside its own origin, holds none of the app, and what there is to use works.
 */
const PAGES = ["/", "/pricing", "/security", "/help", "/from-obsidian", "/terms", "/privacy"];
/** What Chromium on Linux, which has no Web Bluetooth, says of the header that turns it off. Any other name it doesn't know is a mistake. */
const NO_BLUETOOTH = "Permissions-Policy header: Unrecognized feature: 'bluetooth'.";
const phone = () => test.info().project.name.endsWith("-phone");
/** Opens the page, keeping what went wrong and every address it asked for. */
async function open(page: Page, path = "/") {
  const wrong: string[] = [];
  const asked: string[] = [];
  page.on("console", (m) => void (["error", "warning"].includes(m.type()) && !m.text().includes("frame-ancestors") && !m.text().endsWith(NO_BLUETOOTH) && wrong.push(m.text())));
  page.on("pageerror", (e) => void wrong.push(e.message));
  page.on("request", (r) => void asked.push(r.url()));
  page.on("response", (r) => void (r.status() >= 400 && !r.url().endsWith("/favicon.ico") && wrong.push(`${r.status()} ${r.url()}`)));
  const response = await page.goto(path);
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
  for (const path of [...PAGES, "/check/"]) test(`never scrolls sideways, from the narrowest phone to a wide screen: ${path}`, async ({ page }) => {
    await open(page, path);
    for (const width of phone() ? [320, 375, 430] : [641, 768, 1024, 1440, 2200]) {
      await page.setViewportSize({ width, height: 800 });
      const past = await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => !e.matches(".skip, .skip *, .table-scroll *") && e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((e) => e.className || e.tagName));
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

/** Where a request for `path` is answered or sent on, without following it. */
const answer = async (page: Page, path: string, headers: Record<string, string> = {}) => {
  const response = await page.request.get(path, { maxRedirects: 0, headers });
  return [response.status(), response.headers()["location"] ?? ""];
};

test.describe("positive: every page", () => {
  for (const path of PAGES.slice(1)) {
    test(`${path} opens with its policy, asks no other site for anything, and marks itself in the list`, async ({ page, baseURL }) => {
      const { wrong, asked, response } = await open(page, path);
      expect(response.status()).toBe(200);
      expect(response.headers()["content-security-policy"]).toBe(CHECK_CSP);
      expect(asked.filter((url) => new URL(url).origin !== new URL(baseURL!).origin)).toEqual([]);
      expect(wrong).toEqual([]);
      await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByRole("contentinfo").locator("[aria-current=page]")).toHaveAttribute("href", path);
      expect(asked.filter((url) => url.endsWith(".js"))).toHaveLength(path === "/pricing" ? 1 : 0);
    });
  }

  test("every link within the site leads to a page, at the address given", async ({ page }) => {
    const found = new Set<string>();
    for (const path of [...PAGES, "/check/", "/no-such-page"]) {
      await page.goto(path);
      await page.getByRole("heading", { level: 1 }).waitFor();
      for (const href of await page.locator("a[href^='/']").evaluateAll((all) => all.map((a) => a.getAttribute("href")!))) found.add(href.split("#")[0]!);
    }
    expect([...found].sort()).toEqual([...PAGES, "/check/", "/licenses.txt"].sort());
    for (const path of found) expect(await answer(page, path), path).toEqual([200, ""]);
  });

  test("the calculator takes a link's figures, and follows what's typed", async ({ page }) => {
    const { wrong } = await open(page, "/pricing?members=40&seat=15");
    await expect(page.getByTestId("current")).toHaveText("$600");
    await expect(page.getByTestId("ours")).toHaveText("$99");
    await page.locator('input[name="members"]').fill("8");
    await expect(page.getByTestId("ours")).toHaveText("$39");
    expect(wrong).toEqual([]);
  });

  test("the import check leads back to the home page", async ({ page }) => {
    await page.goto("/check/");
    await page.getByRole("link", { name: "Decklepad", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("The whole project, with everyone in it.");
  });
});

test.describe("negative: addresses", () => {
  test("an address with no page says so, as a 404 nobody keeps, and leads on", async ({ page }) => {
    for (const path of ["/no-such-page", "/no-such-page.html", "/404", "/404.html", "/check/no-such-file.js", "/fonts/", "/assets/gone.js"]) {
      const response = await page.goto(path);
      expect([response!.status(), response!.headers()["cache-control"], response!.headers()["content-security-policy"]], path).toEqual([404, "no-store", CHECK_CSP]);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("There's no page here");
    }
  });

  test("another name for the site leads to its own, with the same page asked for", async ({ page }) => {
    test.skip(process.env["SITE_URL"] !== undefined, "a server elsewhere has a name of its own");
    expect(await answer(page, "/help?a=1", { Host: "www.localhost" })).toEqual([308, "https://localhost/help?a=1"]);
  });

  test("doesn't say what serves it, and says HTTPS only for its own name", async ({ page }) => {
    for (const path of ["/", "/no-such-page"]) {
      const headers = (await page.request.get(path)).headers();
      expect(headers["server"], path).toBeUndefined();
      expect(headers["strict-transport-security"], path).toBe("max-age=31536000");
      expect(headers["x-content-type-options"], path).toBe("nosniff");
    }
  });
});

test.describe("edge cases: addresses", () => {
  test("each page has one address: others for it lead there", async ({ page }) => {
    for (const [from, to] of [["/index.html", "/"], ["/index", "/"], ["/pricing.html", "/pricing"], ["/pricing/?members=4&seat=9", "/pricing?members=4&seat=9"], ["/check?a=1", "/check/?a=1"], ["/check/index.html", "/check/"], ["/privacy/", "/privacy"], ["/terms.html", "/terms"], ["/check", "/check/"]] as const) expect(await answer(page, from), from).toEqual([308, to]);
  });

  test("what's named by what it holds is kept, and the rest is asked for again", async ({ page }) => {
    const { asked } = await open(page);
    const script = asked.find((url) => url.endsWith(".js"))!;
    const kept = async (url: string) => (await page.request.get(url)).headers()["cache-control"];
    expect(await kept(script)).toBe("public, max-age=31536000, immutable");
    for (const path of ["/", "/help", "/check/", "/check/sw.js", "/sitemap.xml"]) expect(await kept(path), path).toBe("no-cache");
  });

  test("the calculator's fields are big enough for a finger, and don't make a phone zoom", async ({ page }) => {
    await open(page, "/pricing");
    const fields = await page.getByRole("textbox").all();
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await field.evaluate((e) => Number.parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
    }
  });

  test("reads in full without a script: the calculator's first answer, and the pages of text", async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
    const page = await context.newPage();
    await page.goto("/pricing");
    await expect(page.getByTestId("ours")).toHaveText("$99");
    await page.goto("/security");
    await expect(page.getByRole("heading", { name: "Report a problem" })).toBeVisible();
    await context.close();
  });

  test("leads from its foot to the licenses of the work by others in it", async ({ page }) => {
    await open(page);
    await page.getByRole("contentinfo").getByRole("link", { name: "Open-source licenses" }).click();
    await expect(page).toHaveURL(/\/licenses\.txt$/);
    for (const words of ["Figtree (font)", "SIL OPEN FONT LICENSE", "react-dom"]) await expect(page.locator("body")).toContainText(words);
    expect((await page.request.get("/licenses.txt")).headers()["content-type"]).toBe("text/plain; charset=utf-8");
  });
});
