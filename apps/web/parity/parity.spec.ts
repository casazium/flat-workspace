import { expect, test, type Page } from "@playwright/test";
import { importFiles, journal, nodeHost, PROFILES, runCheck, type StorageLike } from "@workspace/import";
import { writeZip } from "@workspace/import/testing/zip";
import { ADVERSARIAL_CASES, ENGINE_CASES, goldenWorkspaces, type Case } from "./cases.ts";

/**
 * The browser importer gives the same bundle as Node's (docs/design/import-check.md, section 2), in each engine
 * Playwright runs, under the same (browser) size profile. Node's result is made here, in the test's own process.
 */

const PROFILE = PROFILES.browser;
const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const send = (c: Case) => c.files.map((f) => ({ path: f.path, base64: toBase64(f.bytes) }));
type Harness = {
  runImport(files: ReturnType<typeof send>): Promise<string>;
  runCheck(files: ReturnType<typeof send>, options?: { skip?: string | null; reloadOn?: string }): Promise<string>;
  interrupted(): string | null;
};
const harness = (page: Page) => ({
  runImport: (c: Case) => page.evaluate((files) => (window as unknown as Harness).runImport(files), send(c)),
  runCheck: (c: Case, options: { skip?: string | null; reloadOn?: string } = {}) => page.evaluate(([files, o]) => (window as unknown as Harness).runCheck(files, o), [send(c), options] as const),
  interrupted: () => page.evaluate(() => (window as unknown as Harness).interrupted()),
});
const inNode = async (c: Case) => JSON.stringify(await importFiles(c.files, { workers: PROFILE.workers, totalBytes: PROFILE.totalBytes, outputBytes: PROFILE.outputBytes }));
const memory = (): StorageLike => {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};
const checkInNode = async (c: Case, skip: string | null = null) =>
  JSON.stringify(await runCheck(nodeHost, c.files.map((f) => ({ path: f.path, file: new Blob([f.bytes as Uint8Array<ArrayBuffer>]) })), { profile: PROFILE, journal: journal(memory()), skip }));
/** A case's files as one ZIP, wrapped in a top folder as most exports are. */
const zipped = (c: Case): Case => ({ id: `${c.id}.zip`, files: [{ path: "export.zip", bytes: writeZip(c.files.map((f) => ({ name: `Export/${f.path}`, data: f.bytes, utf8: true }))) }] });

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("body[data-ready=true]")).toBeAttached();
});

test.describe("positive", () => {
  test("every golden workspace gives Node's bundle", async ({ page }) => {
    const cases = goldenWorkspaces();
    expect(cases.length).toBeGreaterThan(20);
    for (const c of cases) expect(await harness(page).runImport(c), c.id).toBe(await inNode(c));
  });

  test("every golden workspace, dropped as a ZIP, gives Node's check", async ({ page }) => {
    for (const c of goldenWorkspaces()) {
      const zip = zipped(c);
      const browser = await harness(page).runCheck(zip);
      expect(browser, c.id).toBe(await checkInNode(zip));
      // The ZIP was opened, not counted as one attachment.
      expect(browser, c.id).not.toContain('"path":"export.zip"');
    }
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
    const browser = await harness(page).runImport(c);
    expect(browser).toBe(await inNode(c));
    // The case must actually exercise refusals, or it proves nothing.
    expect(browser).toMatch(/"outcome":"(skipped|failed|approximate)"/);
  });

  for (const c of ADVERSARIAL_CASES) {
    test(`adversarial: ${c.id}`, async ({ page }) => {
      const browser = await harness(page).runImport(c);
      expect(browser).toBe(await inNode(c));
      expect(browser).not.toMatch(/"code":"parse-(crashed|exited|out-of-memory)"/);
      // A case that should fall back must, or it proves nothing; a clean one must stay clean.
      if (c.clean) expect(browser).not.toMatch(/"outcome":"(skipped|failed)"/);
      else expect(browser).toMatch(/"outcome":"(skipped|failed|approximate)"/);
      expect(await page.evaluate(() => ({}) as Record<string, unknown>)).not.toHaveProperty("polluted");
      expect(await page.evaluate(() => "polluted" in Object.prototype)).toBe(false);
    });
  }

  test("refused archive entries are reported, as on Node", async ({ page }) => {
    const zip: Case = {
      id: "refused entries",
      files: [{ path: "export.zip", bytes: writeZip([{ name: "a.md", data: "ok" }, { name: "locked.md", data: "x", flags: 1 }, { name: "link.md", data: "a.md", method: 0, external: 0o120777 << 16 }, { name: "._a.md", data: "" }]) }],
    };
    const browser = await harness(page).runCheck(zip);
    expect(browser).toBe(await checkInNode(zip));
    expect(browser).toContain('"code":"archive-encrypted"');
    expect(browser).toContain('"code":"archive-link"');
  });
});

test.describe("edge cases", () => {
  for (const c of ENGINE_CASES) {
    test(c.id, async ({ page }) => {
      expect(await harness(page).runImport(c)).toBe(await inNode(c));
    });
  }

  test("an empty export", async ({ page }) => {
    const c: Case = { id: "empty", files: [] };
    expect(await harness(page).runImport(c)).toBe(await inNode(c));
  });

  test("after the tab goes down on a file, the next check names it and can leave it out", async ({ page }) => {
    const c: Case = { id: "crash", files: ["a.md", "crash.md", "z.md"].map((path) => ({ path, bytes: new TextEncoder().encode(`# ${path}`) })) };
    const zip = zipped(c);
    // The page reloads as crash.md starts, so this evaluate never returns normally. Wait for the new page's own load:
    // the old page is still "loaded" until the reload takes it away, later in some engines (WebKit) than others.
    await page.evaluate(() => Object.assign(window, { beforeCrash: true }));
    const reloaded = page.waitForEvent("load");
    await harness(page)
      .runCheck(zip, { reloadOn: "crash.md" })
      .catch(() => {});
    await reloaded;
    await page.waitForFunction(() => !("beforeCrash" in window) && document.body.dataset["ready"] === "true");
    expect(await harness(page).interrupted()).toBe("crash.md");
    const browser = await harness(page).runCheck(zip, { skip: "crash.md" });
    expect(browser).toBe(await checkInNode(zip, "crash.md"));
    expect(browser).toContain('"code":"check-stopped-here"');
    expect(await harness(page).interrupted()).toBeNull();
  });
});
