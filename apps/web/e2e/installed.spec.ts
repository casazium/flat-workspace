import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { preview, type PreviewServer } from "vite";
import { closeContexts, editor, newContext, newWorkspace, saved, signIn, signInWithCode, type, openSidebar } from "./helpers.ts";
import { query, titledPage } from "./sharing.ts";

/**
 * The installable app end to end (M1b PR 1): what makes it installable is in the workspace's page and not in a read-only
 * link's, and a tab left open over a new version keeps working, says so, and loses nothing when it's reloaded.
 */
test.afterEach(closeContexts);

const root = new URL("..", import.meta.url).pathname;

/** The built app served again, from a copy that a test can release a new version of, in front of the same services. */
async function release(port: number): Promise<{ origin: string; next: (version: string) => void; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "fw-release-"));
  const dist = join(dir, "dist");
  cpSync(join(root, "dist"), dist, { recursive: true });
  const edit = (file: string, change: (text: string) => string) => {
    const [path, before] = [join(dist, file), readFileSync(join(dist, file), "utf8")];
    const after = change(before);
    if (after === before) throw new Error(`release: nothing to change in ${file}`);
    writeFileSync(path, after);
  };
  // A file the app may ask for late, as it does the parts of SQLite it needs.
  writeFileSync(join(dist, "assets/late-1.js"), "1;");
  edit("sw.js", (s) => s.replace('"files":[', '"files":["/assets/late-1.js",'));
  // The services know the app by its own address, :4321.
  const headers = { origin: "http://localhost:4321" };
  const server: PreviewServer = await preview({
    root,
    logLevel: "error",
    build: { outDir: dist },
    preview: {
      port,
      strictPort: true,
      open: false,
      proxy: {
        "/api": { target: "http://127.0.0.1:4323", headers },
        "/sync": { target: "ws://127.0.0.1:4322", ws: true, headers },
        "^/powersync/": { target: "http://127.0.0.1:8091", ws: true, rewrite: (path) => path.replace(/^\/powersync/, "") },
      },
    },
  });
  return {
    origin: `http://localhost:${port}`,
    next: (version) => {
      rmSync(join(dist, "assets/late-1.js"));
      writeFileSync(join(dist, "assets/late-2.js"), "2;");
      edit("sw.js", (s) => s.replace(/"version":"[^"]+"/, `"version":"${version}"`).replace("/assets/late-1.js", "/assets/late-2.js"));
      edit("index.html", (s) => s.replace(/(name="app-version" content=")[^"]+/, `$1${version}`));
    },
    close: async () => {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const versionOf = (page: Page) => page.locator('meta[name="app-version"]').getAttribute("content");
const shells = (page: Page) => page.evaluate(async () => (await caches.keys()).filter((k) => k.startsWith("fw-shell-")).map((k) => k.slice("fw-shell-".length)).sort());
const statusOf = (page: Page, path: string) => page.evaluate(async (p) => (await fetch(p)).status, path);
/** The app coming back to the front after a while. */
const toFront = (page: Page) =>
  page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 120_000;
    document.dispatchEvent(new Event("visibilitychange"));
    Date.now = now;
  });
const notice = (page: Page) => page.getByText("A new version is ready");

test.describe("positive", () => {
  test("the workspace's page is installable, with a manifest and icons that load", async ({ page, request }) => {
    await page.goto("/pricing");
    await expect(page.locator('link[rel="manifest"]')).toHaveCount(1);
    const manifest = (await (await request.get("/manifest.webmanifest")).json()) as { name: string; icons: Array<{ src: string; sizes: string }> };
    expect(manifest.name).toBe("Workspace");
    const apple = await page.locator('link[rel="apple-touch-icon"]').getAttribute("href");
    for (const { src, sizes } of [...manifest.icons, { src: apple!, sizes: "180x180" }]) {
      const size = await page.evaluate(async (url) => {
        const image = new Image();
        image.src = url;
        await image.decode();
        return `${image.naturalWidth}x${image.naturalHeight}`;
      }, src);
      expect(size, src).toBe(sizes);
    }
  });

  test("a tab open over a new version keeps its files, says so, and loses nothing on Reload", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't run service workers");
    const { workspaceId, invite } = newWorkspace();
    const ada = await signIn(browser, invite, "Ada");
    await titledPage(ada.page, "Alpha");
    await saved(ada.page);
    const served = await release(4326);
    try {
      const context = await newContext(browser);
      const [page, other] = [await context.newPage(), await context.newPage()];
      await page.goto(served.origin);
      await signInWithCode(page, ada.email);
      await page.getByRole("link", { name: "Alpha" }).click();
      await saved(page);
      const first = (await versionOf(page))!;
      await page.evaluate(() => navigator.serviceWorker.ready);
      await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
      // The worker taking over on a first visit is no news.
      await expect(notice(page)).toHaveCount(0);
      await other.goto(served.origin);
      await expect(other.getByRole("link", { name: "Alpha" })).toBeVisible();

      served.next("eeeeeeeeeeee");
      await editor(page).click();
      await type(page, "Written before ");
      await toFront(page);
      await expect(notice(page)).toBeVisible({ timeout: 30_000 });
      await expect(notice(other)).toBeVisible({ timeout: 30_000 });
      await editor(page).click();
      await page.keyboard.press("End");
      await type(page, "and after.");
      await expect(editor(page)).toContainText("Written before and after.");
      expect(await versionOf(page)).toBe(first);
      // The server has only the new version's file; the old one comes from the device.
      expect([await statusOf(page, "/assets/late-1.js"), await statusOf(page, "/assets/late-2.js"), await statusOf(page, "/assets/never.js")]).toEqual([200, 200, 404]);

      await page.getByLabel("Page title").fill("Alpha two");
      await page.getByRole("button", { name: "Reload" }).click();
      await expect(page.locator('meta[name="app-version"]')).toHaveAttribute("content", "eeeeeeeeeeee");
      await expect(page.getByLabel("Page title")).toHaveValue("Alpha two");
      await expect(editor(page)).toContainText("Written before and after.");
      await expect(notice(page)).toHaveCount(0);
      await expect.poll(() => query("SELECT title FROM app.page WHERE workspace_id = $1", [workspaceId])).toEqual([{ title: "Alpha two" }]);

      // The other tab still runs the old version, so its files stay until it is gone.
      await page.waitForTimeout(18_000);
      expect(await shells(page)).toEqual([first, "eeeeeeeeeeee"].sort());
      await other.close();
      await page.reload();
      await expect.poll(() => shells(page), { timeout: 40_000 }).toEqual(["eeeeeeeeeeee"]);
    } finally {
      await closeContexts({ browser });
      await served.close();
    }
  });
});

test.describe("negative", () => {
  test("a read-only link's page can't be installed, and a file that isn't there isn't the app's page", async ({ page, request }) => {
    await page.goto(`/s/${"A".repeat(43)}`);
    await expect(page.getByRole("heading")).toBeVisible();
    for (const tag of ['link[rel="manifest"]', 'link[rel="apple-touch-icon"]', 'meta[name="app-version"]']) await expect(page.locator(tag)).toHaveCount(0);
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
    expect((await request.get("/assets/gone-123.js")).status()).toBe(404);
  });
});

test.describe("edge cases", () => {
  test("Back, after a new version came while the tab was elsewhere, opens the new one and not the browser's copy of the old", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't run service workers");
    const served = await release(4327);
    try {
      const context = await newContext(browser);
      const [page, other] = [await context.newPage(), await context.newPage()];
      await page.goto(`${served.origin}/pricing`);
      await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
      await page.reload();
      const first = await versionOf(page);
      await page.goto("http://localhost:4321/pricing");
      served.next("eeeeeeeeeeee");
      await other.goto(`${served.origin}/pricing`);
      await toFront(other);
      await expect.poll(() => shells(other)).toEqual([first, "eeeeeeeeeeee"].sort());
      // Nobody runs the old version now, so its files go.
      await other.reload();
      await expect.poll(() => shells(other), { timeout: 40_000 }).toEqual(["eeeeeeeeeeee"]);
      await page.goBack();
      await expect(page).toHaveURL(`${served.origin}/pricing`);
      expect(await versionOf(page)).toBe("eeeeeeeeeeee");
    } finally {
      await closeContexts({ browser });
      await served.close();
    }
  });

  test("an iPhone is shown how to add it to the Home Screen, once", async ({ browser }) => {
    const { invite } = newWorkspace();
    const iphone = async (page: Page) =>
      void (await page.addInitScript(() => {
        Object.defineProperty(navigator, "standalone", { value: false });
        Object.defineProperty(navigator, "maxTouchPoints", { value: 5 });
      }));
    const { context, page } = await signIn(browser, invite, "Ada", undefined, iphone, { viewport: { width: 390, height: 844 }, hasTouch: true });
    const note = (p: Page) => p.getByRole("note", { name: "Add to your Home Screen" });
    await expect(note(page)).toContainText("Add to Home Screen");
    // At an iPhone's width the note is in the page list's drawer.
    await openSidebar(page);
    await note(page).getByRole("button", { name: "Don't show this again" }).click();
    await expect(note(page)).toHaveCount(0);
    const again = await context.newPage();
    await iphone(again);
    await again.goto("/");
    await again.getByRole("navigation", { name: "Pages" }).waitFor();
    await expect(note(again)).toHaveCount(0);
  });
});
