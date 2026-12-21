import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { writeZip } from "@workspace/import/testing/zip";
import { grid, one } from "./databases.ts";
import { closeContexts, editor, newWorkspace, openSidebar, signIn } from "./helpers.ts";

/**
 * The whole-workspace export on the whole stack (docs/design/workspace-export.md; decision 0120): a workspace with
 * pages, a file and a database is exported, downloaded and imported into a new one, where it is the same.
 */
test.afterEach(closeContexts);

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const text = (s: string) => new TextEncoder().encode(s);
const START = Buffer.from(
  writeZip([
    { name: "Team/index.md", data: text("# Team\n\nHello **bold** team.\n\n![logo](logo.png)\n") },
    { name: "Team/logo.png", data: new Uint8Array(PIXEL) },
    { name: "Team/costs.csv", data: text("Item,Price\nTea,1234.5\nCake,20\n") },
  ]),
);

const open = async (page: Page, name: "Import" | "Export") => {
  await (await openSidebar(page)).getByRole("link", { name, exact: true }).click();
  await page.getByRole("heading", { name, exact: true }).waitFor();
};
async function importZip(page: Page, zip: Buffer): Promise<void> {
  await open(page, "Import");
  await page.getByTestId("import-files").setInputFiles({ name: "team.zip", mimeType: "application/zip", buffer: zip });
  await page.getByRole("button", { name: "Upload and read" }).click();
  await expect(page.getByTestId("import-progress")).toHaveText(/^Read\./, { timeout: 60_000 });
  await page.getByRole("button", { name: "Start the import" }).click();
  await expect(page.getByTestId("import-made")).toBeVisible({ timeout: 60_000 });
}
/** Presses the screen's export button, waits, and downloads what it made. */
async function exportZip(page: Page, button: string): Promise<{ name: string; zip: Buffer }> {
  await open(page, "Export");
  await page.getByRole("button", { name: button }).click();
  const link = page.getByRole("link", { name: /^Download \(/ });
  await expect(link).toBeVisible({ timeout: 60_000 });
  const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
  return { name: download.suggestedFilename(), zip: await readFile(await download.path()) };
}

test.describe("positive", () => {
  test("an owner exports a workspace, downloads it, and imports it into a new one, where it's the same", async ({ browser }) => {
    const from = newWorkspace(false, "Tea Room", "owner");
    const { page } = await signIn(browser, from.invite, "Olive");
    await importZip(page, START);
    const { name, zip } = await exportZip(page, "Export workspace");
    // The server sends the name with spaces (its route's test checks); WebKit on Linux saves them as underscores.
    expect(name).toMatch(/^Tea[ _]Room[ _]\d{4}-\d\d-\d\d\.zip$/);
    expect(zip.subarray(0, 2).toString()).toBe("PK");

    const to = newWorkspace(false, "New Room", "owner");
    const { page: there } = await signIn(browser, to.invite, "Nina");
    await importZip(there, zip);
    const counts = (id: string) =>
      one(
        `SELECT (SELECT count(*)::int FROM app.page WHERE workspace_id = $1 AND trashed_at IS NULL) AS pages, (SELECT count(*)::int FROM app.attachment WHERE workspace_id = $1) AS files,
           (SELECT array_agg(p.title ORDER BY p.title) FROM app.page p WHERE p.workspace_id = $1 AND p.trashed_at IS NULL) AS titles`,
        [id],
      );
    const before = await counts(from.workspaceId);
    expect(before).toMatchObject({ files: 1, titles: expect.arrayContaining(["Tea", "Cake", "costs"]) });
    expect(await counts(to.workspaceId)).toEqual(before);
    await (await openSidebar(there)).getByRole("link", { name: "Team" }).click();
    await expect(editor(there).locator("strong")).toHaveText("bold", { timeout: 30_000 });
    const image = editor(there).locator("img");
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 30_000 }).toBe(1);
    await (await openSidebar(there)).getByRole("link", { name: "costs" }).click();
    await expect(grid(there).getByRole("gridcell", { name: "Price, Tea" })).toHaveText("1,234.5", { timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("a member's export holds none of the workspace's shared pages, and nobody else can download it", async ({ browser }) => {
    const { invite, workspaceId } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await importZip(page, START);
    const { zip } = await exportZip(page, "Export my Private pages");
    expect(zip.includes("workspace.yaml")).toBe(true);
    for (const no of ["Team.md", "costs", ".png"]) expect(zip.includes(no), no).toBe(false);
    const { id } = (await one<{ id: string }>("SELECT id FROM app.export_job WHERE workspace_id = $1", [workspaceId]))!;
    const { page: other } = await signIn(browser, invite, "Ben");
    expect((await other.request.get(`/api/exports/${id}/download`)).status()).toBe(404);
    expect((await page.request.get(`/api/exports/${id}/download`)).status()).toBe(200);
  });
});

test.describe("edge cases", () => {
  test("an export is still there after the tab closes, and gone once deleted", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const { context, page } = await signIn(browser, invite, "Olive");
    await open(page, "Export");
    await page.getByRole("button", { name: "Export workspace" }).click();
    await expect(page.getByTestId("export-progress").or(page.getByTestId("export-ready"))).toBeVisible();
    await page.close();
    const again = await context.newPage();
    await again.goto("/export");
    await expect(again.getByTestId("export-ready")).toBeVisible({ timeout: 60_000 });
    await again.getByRole("button", { name: "Delete it now" }).click();
    await expect(again.getByTestId("export-ended")).toHaveText("You deleted this export.");
    await expect(again.getByRole("link", { name: /^Download/ })).toHaveCount(0);
  });
});
