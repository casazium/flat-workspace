import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { closeContexts, editor, needsAnotherLoad, networkSwitch, newPage, newWorkspace, saved, signIn, type } from "./helpers.ts";

/**
 * M1 acceptance in real browsers against all three services and Postgres (M1 plan, step 10): sign-in, every block type
 * made through the interface, two browsers editing live, an offline edit that merges, and opening from the local copy.
 */

/** Chooses a slash-menu item by typing "/" and a one-word query into an empty line. */
async function slash(page: import("@playwright/test").Page, query: string): Promise<void> {
  await type(page, `/${query}`);
  await page.getByRole("listbox", { name: "Turn into" }).waitFor();
  await page.keyboard.press("Enter");
}

/**
 * A web image for the image block: a one-pixel PNG from a small server of the test's own, on another origin than the
 * app. (A Playwright route would be simpler, but WebKit doesn't route a page's requests while a service worker controls it.)
 */
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

const imageServers: Server[] = [];

/** Starts the image server, closed after the test; returns the image's address. */
async function serveTestImage(): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url !== "/test-image.png") return void response.writeHead(404).end();
    response.writeHead(200, { "content-type": "image/png", "content-length": PIXEL.length }).end(PIXEL);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  imageServers.push(server);
  return `http://127.0.0.1:${port}/test-image.png`;
}

test.afterEach(closeContexts);
test.afterEach(async () => {
  for (const server of imageServers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test.describe("positive", () => {
  test("signs in with an invite, makes every kind of block, and reads them all back after a reload", async ({ browser }) => {
    needsAnotherLoad();
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    const picture = await serveTestImage();
    await newPage(page);
    await editor(page).click();
    const leave = async () => {
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
    };
    await type(page, "# Heading");
    await page.keyboard.press("Enter");
    await type(page, "- item");
    await leave();
    await type(page, "1. first");
    await leave();
    await type(page, "[] task");
    await leave();
    await type(page, "> quoted");
    await leave();
    await type(page, "---");
    await slash(page, "callout");
    await type(page, "note");
    await leave();
    await slash(page, "toggle");
    await type(page, "summary");
    await leave();
    await slash(page, "image");
    await page.getByLabel("Image link").fill(picture);
    await page.getByRole("button", { name: "Add image" }).click();
    await slash(page, "card");
    await page.getByLabel("Link").fill("https://docs.example.test/guide");
    await page.getByRole("button", { name: "Add link card" }).click();
    await slash(page, "table");
    await type(page, "cell");
    // Leave the table for the empty paragraph after it (End-of-document keys differ between platforms).
    await editor(page).locator(":scope > p").last().click();
    await type(page, "```ts ");
    await type(page, "const x = 1;");
    await saved(page);

    await page.reload();
    await saved(page);
    const body = editor(page);
    for (const selector of ["h1", "ul li", "ol li", '[data-type="todo"]', "blockquote", "hr", "aside", '[data-type="toggle"]', "a.link-card", "table td", 'pre[data-language="ts"]']) {
      await expect(body.locator(selector).first(), selector).toBeVisible();
    }
    // The image loaded from its link, without a referrer.
    const image = body.locator('figure[data-type="image"] img[referrerpolicy="no-referrer"]');
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    await expect(body).toContainText("const x = 1;");
  });

  test("two browsers edit the same page live, and both are saved", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const path = await newPage(a.page);
    const b = await signIn(browser, invite, "Grace");
    await b.page.goto(path);
    await editor(a.page).click();
    await type(a.page, "from Ada");
    await expect(editor(b.page)).toContainText("from Ada");
    await editor(b.page).locator("p").last().click();
    await b.page.keyboard.press("End");
    await type(b.page, " and Grace");
    await expect(editor(a.page)).toContainText("from Ada and Grace");
    await saved(a.page);
    await saved(b.page);
  });
});

test.describe("negative", () => {
  test("an edit made offline is kept and merges with an edit made meanwhile", async ({ browser }) => {
    needsAnotherLoad();
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const network = await networkSwitch(a.context);
    const path = await newPage(a.page);
    await a.page.reload();
    await saved(a.page);
    const b = await signIn(browser, invite, "Grace");
    await b.page.goto(path);
    await editor(a.page).click();
    await type(a.page, "start");
    await expect(editor(b.page)).toContainText("start");
    await network.off();
    await a.page.keyboard.press("Enter");
    await type(a.page, "typed offline");
    await editor(b.page).locator("p").first().click();
    await b.page.keyboard.press("Home");
    await type(b.page, "online ");
    await saved(b.page);
    await expect(editor(a.page)).not.toContainText("online");
    await network.on();
    // Both edits survive, on both sides, and both are stored.
    await expect(editor(b.page)).toContainText("typed offline", { timeout: 30_000 });
    await expect(editor(a.page)).toContainText("online");
    await saved(a.page);
    await saved(b.page);
    await b.page.reload();
    await expect(editor(b.page)).toContainText("typed offline");
    await expect(editor(b.page)).toContainText("online");
  });
});

test.describe("edge cases", () => {
  test("a reload with no network opens the workspace and the page from this device", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't run service workers");
    const { invite } = newWorkspace(true);
    const { context, page } = await signIn(browser, invite, "Ada");
    await page.getByRole("link", { name: /Welcome/ }).click();
    await saved(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("note")).toHaveText("Offline: showing the pages saved on this device.");
    await expect(editor(page)).toContainText("Welcome to the workspace");
    await expect(page.getByRole("status").filter({ hasText: /^Offline/ })).toBeVisible();
  });
});
