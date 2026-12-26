import { execFileSync } from "node:child_process";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { writeZip } from "@workspace/import/testing/zip";
import { closeContexts, editor, newContext, newWorkspace, openScreen, openSidebar, pageAction, saved, signIn } from "./helpers.ts";
import { query } from "./sharing.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * Files that are removed, deleted and found again, on the whole stack (docs/design/removed-files.md; decision 0151):
 * the page service stores the pages, the server's own check does the deleting, and what counts is what a person sees.
 * Only time is made up: the days a file has been off its page, and its versions' running out.
 */
test.afterEach(closeContexts);

const GONE = "This file isn't available.";
const PIXEL = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const text = (s: string) => new TextEncoder().encode(s);
/** An export with a page holding a file and an image, and another page, so the first isn't taken for the root. */
const zip = (words: string, other = "More.") =>
  Buffer.from(
    writeZip([
      { name: "Plan.md", data: text(`# Plan\n\n${words}\n\n[brief](brief.txt)\n\n![logo](logo.png)\n\nThe end.\n`) },
      { name: "brief.txt", data: text(`the brief, ${words}`) },
      { name: "logo.png", data: PIXEL },
      { name: "Other.md", data: text(`# Other\n\n${other}`) },
    ]),
  );

async function importZip(page: Page, buffer: Buffer): Promise<void> {
  await openScreen(page, "Import");
  await page.getByRole("heading", { name: "Import", exact: true }).waitFor();
  await page.getByTestId("import-files").setInputFiles({ name: "team.zip", mimeType: "application/zip", buffer });
  await page.getByRole("button", { name: "Upload and read" }).click();
  await expect(page.getByTestId("import-progress")).toHaveText(/^Read\./, { timeout: 60_000 });
  await page.getByRole("button", { name: "Start the import" }).click();
  await expect(page.getByTestId("import-made")).toBeVisible({ timeout: 60_000 });
}
const fileBlock = (page: Page) => editor(page).locator('[data-type="file"]');
const image = (page: Page) => editor(page).locator('[data-type="image"]');
async function openPlan(page: Page, words: string): Promise<void> {
  await (await openSidebar(page)).getByRole("link", { name: "Plan", exact: true }).click({ timeout: 30_000 });
  await expect(editor(page)).toContainText(words, { timeout: 30_000 });
}
async function bothShown(page: Page): Promise<void> {
  await expect(fileBlock(page).locator("a[href]")).toBeVisible({ timeout: 30_000 });
  await expect(fileBlock(page)).not.toContainText(GONE);
  await expect.poll(() => image(page).locator("img").evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth), { timeout: 30_000 }).toBe(1);
}
async function bothGone(page: Page): Promise<void> {
  await expect(fileBlock(page)).toContainText(GONE, { timeout: 30_000 });
  await expect(fileBlock(page)).toContainText("brief");
  await expect(fileBlock(page).locator("a[href]")).toHaveCount(0);
  await expect(image(page)).toContainText("Image unavailable: logo", { timeout: 30_000 });
}
const filesOf = (workspaceId: string) => query<{ id: string }>("SELECT id FROM app.attachment WHERE workspace_id = $1 ORDER BY id", [workspaceId]);

/** The server's check, in a process of its own as the server's is. */
function check(): string {
  const code = `import { newPool } from "@workspace/db"; import { cleanRemovedFiles } from "./src/attachments/removed.ts";
    const pool = newPool(process.env.DATABASE_URL, 2); console.log(JSON.stringify(await cleanRemovedFiles({ pool }))); await pool.end();`;
  return execFileSync("node", ["--input-type=module", "-e", code], { cwd: new URL("../../server", import.meta.url).pathname, env: { ...process.env, NODE_ENV: "development", DATABASE_URL: E2E_DATABASE_URL }, encoding: "utf8" });
}
/** As if every file of the workspace had been off its page on 31 checks, the last a day ago, whatever is so. */
async function dueNow(workspaceId: string): Promise<void> {
  await query("UPDATE app.attachment SET unused_days = 31 WHERE workspace_id = $1", [workspaceId]);
  await query("INSERT INTO app.file_check (workspace_id, checked_at) VALUES ($1, now() - interval '25 hours') ON CONFLICT (workspace_id) DO UPDATE SET checked_at = EXCLUDED.checked_at", [workspaceId]);
}
async function versionsRunOut(workspaceId: string): Promise<void> {
  await query("DELETE FROM page_bodies.page_history WHERE page_id IN (SELECT id FROM app.page WHERE workspace_id = $1)", [workspaceId]);
  await query("UPDATE page_bodies.page_body SET unkept_authors = NULL WHERE page_id IN (SELECT id FROM app.page WHERE workspace_id = $1)", [workspaceId]);
}
/**
 * Everything on the page taken off it. Selected without the keyboard: on Linux, a browser imitating an iPhone is one to
 * the editor, where Control+A goes to the start of the line, though the keys it's sent are a PC's. The page ends in
 * text, since a selection made this way stops before an image that ends it.
 */
async function clearPage(page: Page): Promise<void> {
  await editor(page).locator("p", { hasText: "words" }).click();
  await editor(page).selectText();
  await page.keyboard.press("Backspace");
  await expect(fileBlock(page)).toHaveCount(0);
  await expect(image(page)).toHaveCount(0);
  await saved(page);
}
async function withPlan(browser: Browser, other?: string) {
  const { workspaceId, invite } = newWorkspace(false, "Files Room", "owner");
  const { page } = await signIn(browser, invite, "Olive");
  await importZip(page, zip("first words", other));
  await openPlan(page, "first words");
  await bothShown(page);
  return { workspaceId, page };
}

test.describe("positive", () => {
  test("files taken off a page go once their days are up and no version shows them, and an undo then says so", async ({ browser }, info) => {
    const { workspaceId, page } = await withPlan(browser);
    const before = await filesOf(workspaceId);
    expect(before).toHaveLength(2);
    await clearPage(page);
    // A version still shows them, or the stored copy that will become one.
    await dueNow(workspaceId);
    check();
    expect(await filesOf(workspaceId)).toEqual(before);
    await versionsRunOut(workspaceId);
    await dueNow(workspaceId);
    check();
    await expect.poll(() => filesOf(workspaceId)).toEqual([]);
    await page.keyboard.press("ControlOrMeta+z");
    // The image may still be drawn from the browser's own memory until the page is loaded again.
    await expect(fileBlock(page)).toContainText(GONE, { timeout: 30_000 });
    await expect(image(page)).toHaveCount(1);
    await saved(page);
    await page.reload();
    await bothGone(page);
    await page.screenshot({ path: info.outputPath("gone.png") });
  });

  test("a page someone has open shows the new files of a re-import, and never says they aren't available", async ({ browser }) => {
    const { workspaceId, page } = await withPlan(browser);
    // Watches every change to the page from now on.
    await page.evaluate((gone) => {
      const seen: string[] = ((window as unknown as { said: string[] }).said = []);
      new MutationObserver(() => {
        const now = document.querySelector(".editor")?.textContent ?? "";
        if (now.includes(gone) || now.includes("Image unavailable")) seen.push(now);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    }, GONE);
    const first = await fileBlock(page).locator("a").getAttribute("href");
    const { page: other } = await signIn(browser, inviteTo(workspaceId), "Ben");
    await importZip(other, zip("second words"));
    await expect(editor(page)).toContainText("second words", { timeout: 30_000 });
    await bothShown(page);
    expect(await fileBlock(page).locator("a").getAttribute("href")).not.toBe(first);
    expect(await page.evaluate(() => (window as unknown as { said: string[] }).said)).toEqual([]);
  });
});

test.describe("negative", () => {
  test("files still on a page are kept, whatever their counts say", async ({ browser }) => {
    const { workspaceId, page } = await withPlan(browser);
    const before = await filesOf(workspaceId);
    await versionsRunOut(workspaceId);
    await dueNow(workspaceId);
    check();
    expect(await filesOf(workspaceId)).toEqual(before);
    await page.reload();
    await bothShown(page);
  });
});

test.describe("edge cases", () => {
  test("a file that comes back is shown again without opening the page again", async ({ browser }) => {
    const { workspaceId, page } = await withPlan(browser);
    // Out of reach for a while, as after a restore or a share taken away and given back: the rows are put by.
    const rows = await query<{ row: unknown }>("SELECT to_jsonb(a) AS row FROM app.attachment a WHERE workspace_id = $1", [workspaceId]);
    await query("DELETE FROM app.attachment WHERE workspace_id = $1", [workspaceId]);
    await page.reload();
    await bothGone(page);
    for (const { row } of rows) await query("INSERT INTO app.attachment SELECT * FROM jsonb_populate_record(null::app.attachment, $1)", [JSON.stringify(row)]);
    await bothShown(page);
  });

  test("a read-only link's viewer is told the same", async ({ browser }) => {
    const { workspaceId, page } = await withPlan(browser);
    await page.getByRole("button", { name: "Share" }).click();
    const dialog = page.getByRole("dialog", { name: "Share “Plan”" });
    await dialog.getByRole("button", { name: "Make a link" }).click();
    const link = new URL(await dialog.getByLabel("Link", { exact: true }).inputValue());
    await expect.poll(async () => (await query("SELECT 1 FROM app.page_link WHERE workspace_id = $1", [workspaceId])).length, { timeout: 30_000 }).toBe(1);
    const viewer = await (await newContext(browser)).newPage();
    await viewer.goto(link.pathname + link.hash);
    await expect(editor(viewer)).toContainText("first words", { timeout: 30_000 });
    await bothShown(viewer);
    await query("DELETE FROM app.attachment WHERE workspace_id = $1", [workspaceId]);
    await viewer.reload();
    await bothGone(viewer);
  });
});

/** A version of the page as it is now, dated 1 December, as if it had been left so for a while. */
function keepVersion(pageId: string): void {
  const code = `import { newPool } from "@workspace/db"; import { decodeDoc, encodeDoc } from "@workspace/editor"; import { load } from "@workspace/sync/store";
    const pool = newPool(process.env.DATABASE_URL, 2); const { snapshot, updates } = await load(pool, process.env.PAGE);
    await pool.query("INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, kind) VALUES ($1, '2026-12-01T12:00:00Z', $2, 'edits')", [process.env.PAGE, Buffer.from(encodeDoc(decodeDoc(snapshot, ...updates)))]); await pool.end();`;
  execFileSync("node", ["--input-type=module", "-e", code], { cwd: new URL("../../server", import.meta.url).pathname, env: { ...process.env, NODE_ENV: "development", DATABASE_URL: E2E_DATABASE_URL, PAGE: pageId }, encoding: "utf8" });
}
const pageOf = async (workspaceId: string, title: string) => (await query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND title = $2", [workspaceId, title]))[0]!.id;

test.describe("positive, files that outlive their page (decision 0159)", () => {
  test("a picture and a file two pages use stay on one when the other is trashed, and when it is deleted", async ({ browser }, info) => {
    const { workspaceId, page } = await withPlan(browser, "More words.\n\n[brief](brief.txt)\n\n![logo](logo.png)\n\nThe end.\n");
    const before = await filesOf(workspaceId);
    expect(before).toHaveLength(2);
    // Each file is kept once, with one of the two pages: that one goes, and the other is read.
    const owners = await query<{ title: string }>("SELECT DISTINCT p.title FROM app.attachment a JOIN app.page p ON p.id = a.page_id WHERE a.workspace_id = $1", [workspaceId]);
    expect(owners).toHaveLength(1);
    const [goes, stays] = owners[0]!.title === "Plan" ? ["Plan", "Other"] : ["Other", "Plan"];
    const gone = await pageOf(workspaceId, goes!);
    const open = async (who: Page) => {
      await (await openSidebar(who)).getByRole("link", { name: stays!, exact: true }).click({ timeout: 30_000 });
      await expect(editor(who)).toContainText("words", { timeout: 30_000 });
    };
    // Opened again from another screen, not by loading the app again: on Linux CI, WebKit's later loads in a context can
    // stall (decision 0026).
    const reopen = async (who: Page) => {
      await openScreen(who, "Import");
      await expect(editor(who)).toHaveCount(0);
      await open(who);
    };
    /** What the server answers someone asking for each file, past whatever the browser holds. */
    const answers = (who: Page) => who.evaluate((ids) => Promise.all(ids.map(async (id) => (await fetch(`/api/attachments/${id}`, { cache: "no-store" })).status)), before.map((f) => f.id));
    await open(page);
    const { page: ben } = await signIn(browser, inviteTo(workspaceId), "Ben");
    await open(ben);
    await bothShown(ben);
    await query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [gone]);
    // Asked at once, before the server has looked where else they are: nobody is told they're gone.
    expect(await answers(ben)).not.toContain(404);
    await reopen(ben);
    await bothShown(ben);
    await expect.poll(() => answers(ben), { timeout: 30_000 }).toEqual([200, 200]);
    await query("DELETE FROM app.page WHERE id = $1", [gone]);
    expect(await answers(ben)).not.toContain(404);
    await reopen(ben);
    await bothShown(ben);
    await expect.poll(() => answers(ben), { timeout: 30_000 }).toEqual([200, 200]);
    await reopen(page);
    await bothShown(page);
    expect(await filesOf(workspaceId)).toEqual(before);
    await ben.screenshot({ path: info.outputPath("outlived.png") });
    // Taken off the last page that had them: page history still shows them, to those who may see it.
    keepVersion(await pageOf(workspaceId, stays!));
    await editor(ben).locator("p", { hasText: "words" }).click();
    await editor(ben).selectText();
    await ben.keyboard.press("Backspace");
    await expect(image(ben)).toHaveCount(0);
    await saved(ben);
    const old = ben.getByRole("region", { name: "Old version" });
    await pageAction(ben, "History");
    await ben.getByRole("complementary", { name: "Page history" }).locator(`ol.versions button:has(time[datetime^="2026-12-01"])`).click();
    await expect.poll(() => old.locator('[data-type="image"] img').evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth), { timeout: 30_000 }).toBe(1);
    const href = await old.locator('[data-type="file"] a').getAttribute("href");
    expect(href).toMatch(/version=/);
    expect(await ben.evaluate(async (url) => (await fetch(url)).text(), href!)).toContain("the brief");
  });
});

/** Another invite to a workspace that is there. */
function inviteTo(workspaceId: string): string {
  const out = execFileSync("node", ["src/admin/bin.ts", "invite", workspaceId, "Files", "Room", "--role", "owner"], {
    cwd: new URL("../../server", import.meta.url).pathname,
    env: { ...process.env, NODE_ENV: "development", DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321" },
    encoding: "utf8",
  });
  const link = new URL(/link:\s+(\S+)/.exec(out)![1]!);
  return link.pathname + link.hash;
}
