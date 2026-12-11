import { expect, test, type Page } from "@playwright/test";
import { importFiles } from "@workspace/import";
import { ENGINE_CASES, goldenWorkspaces, type Case } from "./cases.ts";

/**
 * The browser importer gives the same bundle as Node's (docs/design/import-check.md, section 2), in each engine
 * Playwright runs. Node's bundle is made here, in the test's own process.
 */

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

async function inBrowser(page: Page, c: Case): Promise<string> {
  return page.evaluate((files) => (window as unknown as { runImport: (f: typeof files) => Promise<string> }).runImport(files), c.files.map((f) => ({ path: f.path, base64: toBase64(f.bytes) })));
}
const inNode = async (c: Case) => JSON.stringify(await importFiles(c.files, { workers: 1 }));

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("body[data-ready=true]")).toBeAttached();
});

test.describe("positive", () => {
  test("every golden workspace gives Node's bundle", async ({ page }) => {
    const cases = goldenWorkspaces();
    expect(cases.length).toBeGreaterThan(20);
    for (const c of cases) expect(await inBrowser(page, c), c.id).toBe(await inNode(c));
  });
});

test.describe("negative", () => {
  test("files the readers refuse or fall back on are refused the same way", async ({ page }) => {
    const c: Case = {
      id: "refusals",
      files: [
        { path: "../escape.md", bytes: new TextEncoder().encode("x") },
        { path: "bad\u0000name.md", bytes: new TextEncoder().encode("x") },
        { path: "latin1.md", bytes: new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]) },
        { path: "ragged.csv", bytes: new TextEncoder().encode('a,b\n1\n2,3,4\n"unclosed\n') },
      ],
    };
    const browser = await inBrowser(page, c);
    expect(browser).toBe(await inNode(c));
    // The case must actually exercise refusals, or it proves nothing.
    expect(browser).toMatch(/"outcome":"(skipped|failed|approximate)"/);
  });
});

test.describe("edge cases", () => {
  for (const c of ENGINE_CASES) {
    test(c.id, async ({ page }) => {
      expect(await inBrowser(page, c)).toBe(await inNode(c));
    });
  }

  test("an empty export", async ({ page }) => {
    const c: Case = { id: "empty", files: [] };
    expect(await inBrowser(page, c)).toBe(await inNode(c));
  });
});
