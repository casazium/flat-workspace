import { expect, test, type Page } from "@playwright/test";
import { writeZip } from "@workspace/import/testing/zip";
import { grid, one, sidebar } from "./databases.ts";
import { closeContexts, editor, newWorkspace, openScreen, openSidebar, signIn } from "./helpers.ts";

/**
 * The import screen on the whole stack (M4 PR 3; decision 0062): a ZIP uploaded, read and previewed, a column read the
 * way the member chooses, pages, links, an image and a database written; a tab closed at each stage, another member's
 * import, and a large export. Re-imports (M4 PR 4; decision 0063): changed pages and cells updated live, a page edited
 * here imported beside it, and a folder of pages sharing fields as a database.
 */

test.afterEach(closeContexts);

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const text = (s: string) => new TextEncoder().encode(s);

/** A small export as a ZIP: two pages linked to each other, an image, and a table of prices with decimal commas. */
const EXPORT = Buffer.from(
  writeZip([
    { name: "Team/index.md", data: text("# Team\n\nSee [the plan](plan.md).\n\n![logo](logo.png)\n") },
    { name: "Team/plan.md", data: text("# Plan\n\n- ship it\n") },
    { name: "Team/logo.png", data: new Uint8Array(PIXEL) },
    { name: "Team/costs.csv", data: text('Item,Price,Paid,Share\nTea,"1.234,50 €",25/12/2024,45%\nCake,n/a,01/02/2024,7.5%\n') },
  ]),
);

const openImport = async (page: Page) => {
  await openScreen(page, "Import");
  await page.getByRole("heading", { name: "Import", exact: true }).waitFor();
};
const progress = (page: Page) => page.getByTestId("import-progress");

/** Picks the ZIP and uploads it; waits until the server has read it. */
async function uploadAndRead(page: Page, zip = EXPORT, name = "team-export.zip"): Promise<void> {
  await page.getByTestId("import-files").setInputFiles({ name, mimeType: "application/zip", buffer: zip });
  await expect(page.getByLabel(/Name of this export/)).toHaveValue(name.replace(/\.zip$/, ""));
  await page.getByRole("button", { name: "Upload and read" }).click();
  await expect(progress(page)).toHaveText(/^Read\./, { timeout: 60_000 });
}

test.describe("positive", () => {
  test("a member imports a ZIP: the report, a column read their way, then pages, a link, an image and a database", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await uploadAndRead(page);
    await expect(page.getByRole("region", { name: "What we found" })).toContainText("Found 2 pages, 1 table and 1 other file.");
    const table = page.getByRole("region", { name: "costs" });
    await table.getByLabel("Price reads as").selectOption("number-comma");
    await expect(table.getByRole("row", { name: /Price/ })).toContainText("1.234,50 € → 1,234.5");
    await table.getByLabel("Paid reads as").selectOption("date-dmy");
    await page.getByRole("button", { name: "Start the import" }).click();
    await expect(page.getByTestId("import-made")).toHaveText("Added 2 pages, 1 database with 2 rows and 1 file.", { timeout: 60_000 });
    await expect.poll(async () => (await one<{ state: string }>("SELECT state FROM app.import_job WHERE workspace_id = $1", [workspaceId]))?.state).toBe("done");
    await expect(sidebar(page).getByRole("link", { name: "costs" })).toBeVisible({ timeout: 30_000 });

    await page.getByRole("region", { name: "Imported" }).getByRole("link", { name: "Team" }).click();
    await expect(editor(page)).toContainText("Plan", { timeout: 30_000 });
    const image = editor(page).locator("img");
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { timeout: 30_000 }).toBe(1);

    await (await openSidebar(page)).getByRole("link", { name: "costs" }).click();
    await expect(grid(page).getByRole("gridcell", { name: "Price, Tea" })).toHaveText("1,234.5", { timeout: 30_000 });
    await expect(grid(page).getByRole("gridcell", { name: "Paid, Tea" })).toHaveText("Dec 25, 2024");
    await expect(grid(page).getByRole("gridcell", { name: "Price, Cake" })).toHaveText("");
    await expect(grid(page).getByRole("gridcell", { name: "Share, Tea" })).toHaveText("45%");
    await expect(grid(page).getByRole("gridcell", { name: "Share, Cake" })).toHaveText("7.5%");
  });
});

/** The export again, with the plan rewritten, a price changed and a row added. */
const CHANGED = Buffer.from(
  writeZip([
    { name: "Team/index.md", data: text("# Team\n\nSee [the plan](plan.md).\n\n![logo](logo.png)\n") },
    { name: "Team/plan.md", data: text("# Plan\n\n- ship it twice\n") },
    { name: "Team/logo.png", data: new Uint8Array(PIXEL) },
    { name: "Team/costs.csv", data: text('Item,Price,Paid,Share\nTea,"2.000,00 €",25/12/2024,50%\nCake,n/a,01/02/2024,7.5%\nPie,"3,00 €",03/02/2024,5%\n') },
  ]),
);

test.describe("positive", () => {
  test("an export imported again updates an open page live and a table's cells, and adds the new row", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { context, page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await uploadAndRead(page);
    const table = page.getByRole("region", { name: "costs" });
    await table.getByLabel("Price reads as").selectOption("number-comma");
    await table.getByLabel("Paid reads as").selectOption("date-dmy");
    await page.getByRole("button", { name: "Start the import" }).click();
    await expect(page.getByTestId("import-made")).toHaveText(/^Added 2 pages/, { timeout: 60_000 });

    // The plan open in another tab while the export is imported again.
    const reader = await context.newPage();
    await reader.goto("/");
    await (await openSidebar(reader)).getByRole("link", { name: "Plan" }).click();
    await expect(editor(reader)).toContainText("ship it", { timeout: 30_000 });

    await page.getByRole("button", { name: "Import another export" }).click();
    await uploadAndRead(page, CHANGED);
    await expect(page.getByTestId("reimport-line")).toHaveText("This export was imported before: 1 page and 1 row changed, 1 new row; 2 unchanged.");
    await expect(page.getByRole("region", { name: "costs" }).getByRole("row", { name: /Price/ })).toContainText("(as before)");
    await page.getByRole("button", { name: "Start the import" }).click();
    await expect(page.getByTestId("import-updated")).toHaveText("Updated 1 page and 1 row; 2 unchanged.", { timeout: 60_000 });
    await expect(editor(reader)).toContainText("ship it twice", { timeout: 30_000 });

    await (await openSidebar(page)).getByRole("link", { name: "costs" }).click();
    await expect(grid(page).getByRole("gridcell", { name: "Price, Tea" })).toHaveText("2,000", { timeout: 30_000 });
    await expect(grid(page).getByRole("gridcell", { name: "Price, Pie" })).toHaveText("3");
    await expect(grid(page).getByRole("gridcell", { name: "Paid, Pie" })).toHaveText("Feb 3, 2024");
    await expect(grid(page).getByRole("gridcell", { name: "Share, Tea" })).toHaveText("50%");
    await expect(grid(page).getByRole("gridcell", { name: "Share, Pie" })).toHaveText("5%");
  });

  test("a page edited here is left alone, its export imported beside it; a folder sharing fields becomes a database", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    const books = (author: string) =>
      Buffer.from(
        writeZip([
          { name: "Shelf/Books/dune.md", data: text(`---\nauthor: ${author}\nyear: 1965\n---\n# Dune\n\nSand.\n`) },
          { name: "Shelf/Books/emma.md", data: text("---\nauthor: Austen\nyear: 1815\n---\n# Emma\n\nMatchmaking.\n") },
          { name: "Shelf/notes.md", data: text("# Notes\n\nFirst.\n") },
        ]),
      );
    await openImport(page);
    await uploadAndRead(page, books("Herbert"), "shelf.zip");
    const folder = page.getByRole("region", { name: "Books" });
    await expect(folder).toContainText("a folder of 2 pages");
    await expect(folder.getByRole("radio", { name: /^a database/ })).toBeChecked();
    await page.getByRole("button", { name: "Start the import" }).click();
    await expect(page.getByTestId("import-made")).toHaveText("Added 1 page, 1 database with 2 rows and 0 files.", { timeout: 60_000 });
    await (await openSidebar(page)).getByRole("link", { name: "Books" }).click();
    await expect(grid(page).getByRole("gridcell", { name: "author, Dune" })).toHaveText("Herbert", { timeout: 30_000 });

    // Notes edited here, then the export changes it too.
    await (await openSidebar(page)).getByRole("link", { name: "Notes" }).click();
    await editor(page).getByText("First.").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Mine.");
    await expect(editor(page)).toContainText("First. Mine.");
    await expect(page.locator(".save-state")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });

    const changed = Buffer.from(
      writeZip([
        { name: "Shelf/Books/dune.md", data: text("---\nauthor: F. Herbert\nyear: 1965\n---\n# Dune\n\nSand.\n") },
        { name: "Shelf/Books/emma.md", data: text("---\nauthor: Austen\nyear: 1815\n---\n# Emma\n\nMatchmaking.\n") },
        { name: "Shelf/notes.md", data: text("# Notes\n\nSecond.\n") },
      ]),
    );
    await openImport(page);
    await page.getByRole("button", { name: "Import another export" }).click();
    await uploadAndRead(page, changed, "shelf.zip");
    const edited = page.getByRole("list", { name: "Changed here and in the export" });
    await edited.getByLabel(/Notes/).check();
    await page.getByRole("button", { name: "Start the import" }).click();
    await expect(page.getByTestId("import-updated")).toHaveText("Updated 1 row; 1 unchanged.", { timeout: 60_000 });
    await expect(page.getByTestId("import-made")).toHaveText(/^Added 1 page,/);

    await (await openSidebar(page)).getByRole("link", { name: "Notes (imported again)" }).click();
    await expect(editor(page)).toContainText("Second.", { timeout: 30_000 });
    await (await openSidebar(page)).getByRole("link", { name: "Notes", exact: true }).click();
    await expect(editor(page)).toContainText("First. Mine.", { timeout: 30_000 });
    await (await openSidebar(page)).getByRole("link", { name: "Books" }).click();
    await expect(grid(page).getByRole("gridcell", { name: "author, Dune" })).toHaveText("F. Herbert", { timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("another member sees an import that's open, can't start their own, and an owner can cancel it", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const member = await signIn(browser, invite, "Ada");
    await openImport(member.page);
    await uploadAndRead(member.page);
    await openImport(owner.page);
    await expect(owner.page.getByText("Waiting for the member who started it to check it and start it.")).toBeVisible();
    await expect(owner.page.getByRole("button", { name: "Start the import" })).toHaveCount(0);
    await owner.page.getByRole("button", { name: "Cancel the import" }).click();
    await expect(progress(owner.page)).toHaveText("The import was cancelled.");
    // The member's screen shows it the next time it asks, with who cancelled it, and lets them start again.
    await member.page.reload();
    await expect(progress(member.page)).toHaveText("The import was cancelled.", { timeout: 30_000 });
    await expect(member.page.getByText("Cancelled by an owner or admin. Anything written before it stopped is kept.")).toBeVisible();
    await member.page.getByRole("button", { name: "Import another export" }).click();
    await expect(member.page.getByTestId("import-drop")).toBeVisible();
  });
});

test.describe("edge cases", () => {
  test("a tab closed after the upload, and again while writing, finds the import where it is", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { context, page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await uploadAndRead(page);
    await page.close();

    const again = await context.newPage();
    await again.goto("/import");
    // Closed once the server has the start, while it writes: closed at the click, WebKit can drop the request itself.
    const started = again.waitForResponse((r) => r.request().method() === "POST" && /\/api\/imports\/[^/]+\/start$/.test(new URL(r.url()).pathname));
    await again.getByRole("button", { name: "Start the import" }).click();
    expect((await started).ok()).toBe(true);
    await again.close();

    const last = await context.newPage();
    await last.goto("/import");
    await expect(last.getByTestId("import-made")).toHaveText(/^Added 2 pages/, { timeout: 60_000 });
  });

  test("a large export: a thousand pages in folders and a 5,000-row table", async ({ browser }) => {
    test.setTimeout(400_000);
    const entries = [];
    for (let f = 0; f < 10; f++) for (let p = 0; p < 100; p++) entries.push({ name: `Big/Folder ${f}/Page ${p}.md`, data: text(`# Page ${f}.${p}\n\nSome text for page ${p}, linking to [the next](Page ${(p + 1) % 100}.md).\n`) });
    const rows = Array.from({ length: 5000 }, (_, i) => `Row ${i},${i * 3},2026-01-${String((i % 28) + 1).padStart(2, "0")}`);
    entries.push({ name: "Big/numbers.csv", data: text(`Name,Amount,When\n${rows.join("\n")}\n`) });
    const { workspaceId, invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await uploadAndRead(page, Buffer.from(writeZip(entries)), "big.zip");
    await expect(page.getByRole("region", { name: "numbers" })).toContainText("5,000 rows");
    await page.getByRole("button", { name: "Start the import" }).click();
    await expect(progress(page)).toHaveText(/^Writing part \d+ of \d+$/, { timeout: 60_000 });
    await expect(page.getByTestId("import-made")).toHaveText("Added 1,010 pages, 1 database with 5,000 rows and 0 files.", { timeout: 300_000 });
    const counted = await one<{ pages: string; rows: string }>(
      "SELECT count(*) FILTER (WHERE kind = 'page') AS pages, count(*) FILTER (WHERE kind = 'row') AS rows FROM app.page WHERE workspace_id = $1",
      [workspaceId],
    );
    expect(counted).toEqual({ pages: "1010", rows: "5000" });
  });
});

/** A page of notes with one inside and a table, a second page, and nothing else. */
const NOTEBOOK = Buffer.from(
  writeZip([
    { name: "Notebook/Work/index.md", data: text("# Work\n\nAll of it.\n") },
    { name: "Notebook/Work/ideas.md", data: text("# Ideas\n\nA kite.\n") },
    { name: "Notebook/Work/costs.csv", data: text("Item,Price\nTea,3\nCake,4\n") },
    { name: "Notebook/diary.md", data: text("# Diary\n\nMonday.\n") },
  ]),
);
const takeBack = async (page: Page) => {
  await page.getByRole("button", { name: "Take this import back" }).click();
  return page.getByTestId("import-back-lines");
};

test.describe("positive", () => {
  test("an import taken back goes to the trash but for a page changed here, comes back from there, and can be imported anew", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await uploadAndRead(page, NOTEBOOK, "notebook.zip");
    await page.getByRole("button", { name: "Start the import" }).click();
    await expect(page.getByTestId("import-made")).toHaveText("Added 3 pages, 1 database with 2 rows and 0 files.", { timeout: 60_000 });

    await (await openSidebar(page)).getByRole("link", { name: "Diary" }).click();
    await editor(page).getByText("Monday.").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Rain.");
    await expect(page.locator(".save-state")).toHaveAttribute("data-state", "saved", { timeout: 30_000 });

    await openImport(page);
    await expect(await takeBack(page)).toHaveText("2 pages and 1 database with 2 rows go to the trash.1 stays, because of changes made after the import.");
    await expect(page.getByRole("list", { name: "What stays" })).toHaveText("Diary: its text was changed");
    await page.getByRole("button", { name: "Move to the trash" }).click();
    await expect(page.getByTestId("import-taken-back")).toHaveText("2 pages and 1 database with 2 rows went to the trash. 1 stayed, because of changes made after the import.");
    await openSidebar(page);
    await expect(sidebar(page).getByRole("link", { name: "Work" })).toHaveCount(0, { timeout: 30_000 });
    await expect(sidebar(page).getByRole("link", { name: "Diary" })).toBeVisible();

    // Restoring its top page brings back what went with it.
    await sidebar(page).getByRole("link", { name: "Trash" }).click();
    await page.getByRole("button", { name: /^Restore/ }).first().click();
    await expect((await openSidebar(page)).getByRole("link", { name: "costs" })).toBeVisible({ timeout: 30_000 });
    await sidebar(page).getByRole("link", { name: "costs" }).click();
    await expect(grid(page).getByRole("gridcell", { name: "Price, Tea" })).toHaveText("3", { timeout: 30_000 });

    // Nothing is made twice, the page that stayed among it.
    await openImport(page);
    await page.getByRole("button", { name: "Import another export" }).click();
    await uploadAndRead(page, NOTEBOOK, "notebook.zip");
    await expect(page.getByTestId("reimport-line")).toHaveText(/^This export was imported before: nothing changed;/);
  });
});

test.describe("negative", () => {
  test("a member can't take back another's import; an owner can, and the member sees it gone", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const olga = await signIn(browser, invite, "Olga");
    await one(`UPDATE app.workspace_member SET role = 'owner' WHERE workspace_id = $1 AND user_id = (SELECT id FROM auth."user" WHERE email = $2) RETURNING role`, [workspaceId, olga.email]);
    await olga.page.reload();
    const ada = await signIn(browser, invite, "Ada");
    await openImport(ada.page);
    await uploadAndRead(ada.page, NOTEBOOK, "notebook.zip");
    await ada.page.getByRole("button", { name: "Start the import" }).click();
    await expect(ada.page.getByTestId("import-made")).toBeVisible({ timeout: 60_000 });
    const ben = await signIn(browser, invite, "Ben");
    await openImport(ben.page);
    await expect(ben.page.getByTestId("import-drop")).toBeVisible();
    await expect(ben.page.getByRole("region", { name: "Earlier imports" })).toHaveCount(0);

    await openImport(olga.page);
    await olga.page.getByRole("region", { name: "Earlier imports" }).getByRole("button", { name: /^notebook, / }).click();
    await expect(await takeBack(olga.page)).toHaveText("3 pages and 1 database with 2 rows go to the trash.");
    await olga.page.getByRole("button", { name: "Move to the trash" }).click();
    await expect(olga.page.getByTestId("import-taken-back")).toBeVisible();
    await openSidebar(ada.page);
    await expect(sidebar(ada.page).getByRole("link", { name: "Diary" })).toHaveCount(0, { timeout: 30_000 });
  });
});
