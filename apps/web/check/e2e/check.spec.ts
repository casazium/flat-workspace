import { expect, test, type Page, type Request } from "@playwright/test";
import { writeZip } from "@workspace/import/testing/zip";
import { CHECK_CSP } from "../../src/check/csp.ts";

/**
 * The import check in a browser: a dropped export becomes a report with nothing sent anywhere (plan, section 6).
 * "Nothing sent" is checked two ways: the page's policy blocks every kind of request a script can make, and between
 * the drop and the report the page loads nothing but its own built scripts.
 */

const EXPORT = Buffer.from(
  writeZip([
    { name: "Home.md", data: "# Home\n\nHello <iframe src=x></iframe>\n\n[Plans](Plans/Q1.md)\n" },
    { name: "Plans/Q1.md", data: "Plans ![chart](chart.png)\n" },
    { name: "Tasks.csv", data: "Name,Due\nWrite,2026-01-02\nShip,2026-02-03\n" },
    { name: "__MACOSX/._Home.md", data: "" },
  ]),
);
const pickZip = (page: Page) => page.getByTestId("pick-files").setInputFiles({ name: "export.zip", mimeType: "application/zip", buffer: EXPORT });

test.describe("positive", () => {
  test("checks a picked ZIP and shows the report, loading nothing but its own scripts meanwhile", async ({ page, baseURL }) => {
    await page.goto("/check/");
    await expect(page.getByRole("heading", { name: "Check your export before you move" })).toBeVisible();
    const during: Request[] = [];
    page.on("request", (request) => during.push(request));
    // A request the policy blocks never shows as a request; the attempt shows as a violation, and is a bug too.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { violations: string[] }).violations = seen;
      document.addEventListener("securitypolicyviolation", (event) => seen.push(`${event.effectiveDirective} ${event.blockedURI}`));
    });
    await pickZip(page);
    await expect(page.getByTestId("report")).toBeVisible();
    page.removeAllListeners("request");
    expect(await page.evaluate(() => (window as unknown as { violations: string[] }).violations)).toEqual([]);

    await expect(page.getByTestId("headline-found")).toHaveText("Found 2 pages, 1 table and 0 other files.");
    await expect(page.getByTestId("headline-exact")).toHaveText(/^\d{1,2}% carries over exactly$/);
    await expect(page.getByTestId("ignored")).toHaveText("Not checked: 1 system file.");
    await expect(page.locator('[data-group="approximate"]')).toContainText("Home.md");
    await expect(page.getByTestId("scores").locator("tbody tr")).toHaveCount(2);

    // At most the importer's worker script, from our own origin, sent with the same policy, so it can't connect either.
    for (const request of during) {
      const url = new URL(request.url());
      expect(`${request.method()} ${url.origin}`, request.url()).toBe(`GET ${new URL(baseURL!).origin}`);
      expect(url.pathname).toMatch(/^\/check\/assets\/import-worker-[\w-]+\.js$/);
      expect(request.postData()).toBeNull();
      expect((await request.response())?.headers()["content-security-policy"]).toBe(CHECK_CSP);
    }
  });

  test("saves the report, with names and without", async ({ page }) => {
    await page.goto("/check/");
    await pickZip(page);
    await expect(page.getByTestId("report")).toBeVisible();
    const saved = async (button: string) => {
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: button }).click()]);
      const stream = await download.createReadStream();
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      return { name: download.suggestedFilename(), text: Buffer.concat(chunks).toString("utf8") };
    };
    const full = await saved("Download the report");
    const bare = await saved("Download it without names");
    expect(full.name).toMatch(/^import-check-\d{4}-\d{2}-\d{2}\.md$/);
    expect(bare.name).toMatch(/^import-check-\d{4}-\d{2}-\d{2}-without-names\.md$/);
    expect(full.text).toContain("Home\\.md");
    expect(bare.text).not.toContain("Home");
  });

  test("works offline once loaded", async ({ page, context, browserName }) => {
    test.skip(browserName !== "chromium", "Playwright drives service workers in Chromium only");
    await page.goto("/check/");
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    // Reloaded under the worker, then offline: the page and the importer's worker come from its cache.
    await page.reload();
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    await context.setOffline(true);
    await page.reload();
    await pickZip(page);
    await expect(page.getByTestId("report")).toBeVisible();
    await expect(page.getByTestId("headline-found")).toHaveText("Found 2 pages, 1 table and 0 other files.");
    await context.setOffline(false);
  });
});

test.describe("negative", () => {
  test("blocks every request a script on the page could make", async ({ page }) => {
    const response = await page.goto("/check/");
    expect(response!.headers()["content-security-policy"]).toBe(CHECK_CSP);
    const outcome = await page.evaluate(async () => {
      const violations: string[] = [];
      document.addEventListener("securitypolicyviolation", (event) => violations.push(event.effectiveDirective));
      const settle = async (attempt: () => Promise<unknown>) => attempt().then(() => "sent", () => "blocked");
      const results = {
        fetchSameOrigin: await settle(() => fetch("/check/")),
        fetchElsewhere: await settle(() => fetch("https://example.com/")),
        xhr: await settle(
          () =>
            new Promise((resolve, reject) => {
              try {
                const x = new XMLHttpRequest();
                x.open("GET", "/check/");
                x.onload = resolve;
                x.onerror = reject;
                x.send();
              } catch (error) {
                reject(error);
              }
            }),
        ),
        socket: await settle(
          () =>
            new Promise((resolve, reject) => {
              try {
                const s = new WebSocket(`ws://${location.host}/sync`);
                s.onopen = resolve;
                s.onerror = reject;
              } catch (error) {
                reject(error);
              }
            }),
        ),
        beacon: (() => {
          try {
            return navigator.sendBeacon("/check/", "data") ? "queued" : "blocked";
          } catch {
            return "blocked";
          }
        })(),
      };
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { results, violations: [...new Set(violations)] };
    });
    expect(outcome.results).toMatchObject({ fetchSameOrigin: "blocked", fetchElsewhere: "blocked", xhr: "blocked", socket: "blocked" });
    // A browser may queue a beacon before checking the policy, but the policy still stops it: it shows as a violation.
    expect(outcome.violations).toContain("connect-src");
  });

  test("cancels a check", async ({ page }) => {
    await page.goto("/check/");
    // Enough files that the check is still reading when Cancel is pressed.
    const many = Buffer.from(writeZip(Array.from({ length: 3_000 }, (_, i) => ({ name: `p${i}.md`, data: `# Page ${i}\n\n${"words ".repeat(200)}\n` }))));
    await page.getByTestId("pick-files").setInputFiles({ name: "big.zip", mimeType: "application/zip", buffer: many });
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByText("Check cancelled. Nothing was kept.")).toBeVisible();
    await expect(page.getByTestId("report")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("checks dropped files, and leaves out the file a crashed check stopped on, when asked", async ({ page }) => {
    await page.goto("/check/");
    // As a tab that went down while reading Home.md leaves its journal.
    await page.evaluate(() => sessionStorage.setItem("import-check:checking", "Home.md"));
    await page.reload();
    await expect(page.getByTestId("interrupted")).toContainText("The last check stopped while reading Home.md.");
    await page.getByRole("button", { name: "Leave it out next time" }).click();
    await expect(page.getByTestId("skipping")).toHaveText("Your next check leaves out Home.md.");

    // A drop: the browser gives the files of a DataTransfer built in the page.
    const transfer = await page.evaluateHandle((files) => {
      const t = new DataTransfer();
      for (const [name, text] of files) t.items.add(new File([text], name));
      return t;
    }, [["Home.md", "# Home\n"], ["Notes.md", "Some notes.\n"]] as [string, string][]);
    await page.getByTestId("drop-zone").dispatchEvent("drop", { dataTransfer: transfer });
    await expect(page.getByTestId("report")).toBeVisible();
    await expect(page.locator('[data-group="lost"]')).toContainText("The check stopped on this file last time, so it was skipped this time.");
    await expect(page.locator('[data-group="lost"]')).toContainText("Home.md");
    await expect(page.getByTestId("headline-found")).toHaveText("Found 1 page, 0 tables and 0 other files.");
    expect(await page.evaluate(() => sessionStorage.getItem("import-check:checking"))).toBeNull();
  });

  test("leads to the licenses of the work by others in it", async ({ page }) => {
    await page.goto("/check/");
    await page.getByRole("link", { name: "Open-source licenses" }).click();
    await expect(page).toHaveURL(/\/check\/licenses\.txt$/);
    // parse5 runs only in the importer's worker, which is built on its own.
    for (const name of ["react-dom", "parse5", "yaml"]) await expect(page.locator("body")).toContainText(new RegExp(`^${name} \\d`, "m"));
  });
});
