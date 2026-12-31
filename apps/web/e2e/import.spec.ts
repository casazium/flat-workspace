import { expect, test, type Page } from "@playwright/test";
import { writeZip } from "@workspace/import/testing/zip";
import { grid, one, sidebar } from "./databases.ts";
import { closeContexts, editor, newWorkspace, openSidebar, phone, signIn } from "./helpers.ts";
import { openImport, startImport, step, toTables, uploadAndRead } from "./imports.ts";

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

const progress = (page: Page) => page.getByTestId("import-progress");

test.describe("positive", () => {
  test("a member imports a ZIP: the report, a column read their way, then pages, a link, an image and a database", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await uploadAndRead(page, EXPORT, "team-export.zip");
    await expect(page.getByRole("region", { name: "What we found" })).toContainText("Found 2 pages, 1 table and 1 other file.");
    await toTables(page);
    const table = page.getByRole("region", { name: "costs" });
    await table.getByLabel("Price reads as").selectOption("number-comma");
    await expect(table.getByRole("row", { name: /Price/ })).toContainText("1.234,50 € → 1,234.5");
    await table.getByLabel("Paid reads as").selectOption("date-dmy");
    await startImport(page);
    await expect(page.getByTestId("import-made")).toHaveText("Added 2 pages, 1 database with 2 rows and 1 file.", { timeout: 60_000 });
    await expect.poll(async () => (await one<{ state: string }>("SELECT state FROM app.import_job WHERE workspace_id = $1", [workspaceId]))?.state).toBe("done");
    await expect(sidebar(page).getByRole("link", { name: "costs" })).toBeVisible({ timeout: 30_000 });

    await page.getByRole("list", { name: "Worth opening" }).getByRole("link", { name: "Team" }).click();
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
    await uploadAndRead(page, EXPORT, "team-export.zip");
    await toTables(page);
    const table = page.getByRole("region", { name: "costs" });
    await table.getByLabel("Price reads as").selectOption("number-comma");
    await table.getByLabel("Paid reads as").selectOption("date-dmy");
    await startImport(page);
    await expect(page.getByTestId("import-made")).toHaveText(/^Added 2 pages/, { timeout: 60_000 });

    // The plan open in another tab while the export is imported again.
    const reader = await context.newPage();
    await reader.goto("/");
    await (await openSidebar(reader)).getByRole("link", { name: "Plan" }).click();
    await expect(editor(reader)).toContainText("ship it", { timeout: 30_000 });

    await page.getByRole("button", { name: "Import another export" }).click();
    await uploadAndRead(page, CHANGED, "team-export.zip");
    await expect(page.getByTestId("reimport-line")).toHaveText("This export was imported before: 1 page and 1 row changed, 1 new row; 2 unchanged.");
    await toTables(page);
    await expect(page.getByRole("region", { name: "costs" }).getByRole("row", { name: /Price/ })).toContainText("(as before)");
    await startImport(page);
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
    await toTables(page);
    const folder = page.getByRole("region", { name: "Books" });
    await expect(folder).toContainText("a folder of 2 pages");
    await expect(folder.getByRole("radio", { name: /^a database/ })).toBeChecked();
    await startImport(page);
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
    await startImport(page);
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
    await uploadAndRead(member.page, EXPORT, "team-export.zip");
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
    await expect(member.page.getByRole("heading", { name: "Where it goes" })).toBeVisible();
  });
});

test.describe("edge cases", () => {
  test("a tab closed after the upload, and again while writing, finds the import where it is", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { context, page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await uploadAndRead(page, EXPORT, "team-export.zip");
    await page.close();

    const again = await context.newPage();
    await again.goto("/import");
    // Closed once the server has the start, while it writes: closed at the click, WebKit can drop the request itself.
    const started = again.waitForResponse((r) => r.request().method() === "POST" && /\/api\/imports\/[^/]+\/start$/.test(new URL(r.url()).pathname));
    await startImport(again);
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
    await toTables(page);
    await expect(page.getByRole("region", { name: "numbers" })).toContainText("5,000 rows");
    await startImport(page);
    await expect(progress(page)).toHaveText(/^Moved [\d,]+ of 1,010 pages and [\d,]+ of 5,000 rows$/, { timeout: 60_000 });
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
    await startImport(page);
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
    await startImport(ada.page);
    await expect(ada.page.getByTestId("import-made")).toBeVisible({ timeout: 60_000 });
    const ben = await signIn(browser, invite, "Ben");
    await openImport(ben.page);
    await expect(ben.page.getByRole("heading", { name: "Where it goes" })).toBeVisible();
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

/** A folder as people keep them: links that work and one that doesn't, a lost picture, a table to decide on and one that reads clearly. */
const MESSY = Buffer.from(
  writeZip([
    { name: "Home/index.md", data: text("# Home\n\nSee [[Trips]] and [[Nowhere]].\n\n![map](lost.png)\n") },
    { name: "Home/Trips.md", data: text("---\ntags: [travel]\n---\n# Trips\n\n- [x] pack\n- [ ] go, with [home](index.md)\n") },
    { name: "Home/.app/settings.json", data: text("{}") },
    { name: "Home/spend.csv", data: text('What,Price,When\nTrain,"1.234,50 €",01/02/2024\nBus,"3,00 €",03/04/2024\n') },
    { name: "Home/stock.csv", data: text("Thing,Count\nTea,3\nCake,4\n") },
  ]),
);
/** Nothing on the screen is wider than the screen. */
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test.describe("positive", () => {
  test("a messy folder, from the first question to the last screen, closed and opened again at each step", async ({ browser }) => {
    test.setTimeout(180_000);
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const { context, page: first } = await signIn(browser, invite, "Ada");
    let page = first;
    /** Closes the tab and opens the import in another, as someone coming back later does. */
    const reopen = async () => {
      await page.close();
      page = await context.newPage();
      await page.goto("/import");
    };
    await openImport(page);
    await expect(page.getByRole("radio", { name: /^Just me/ })).toBeChecked();
    await fits(page);
    if (phone()) {
      // Only this step's name shows; the others are numbers.
      const names = page.getByRole("list", { name: "Steps" }).locator(".step-name");
      expect((await names.nth(0).boundingBox())!.width).toBeGreaterThan(40);
      expect((await names.nth(1).boundingBox())!.width).toBeLessThanOrEqual(1);
      for (const control of [page.locator(".import-audience").first(), page.getByRole("button", { name: "Next: your files" })]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await reopen();
    await uploadAndRead(page, MESSY, "home.zip", "Just me");
    await expect(step(page, "What we found")).toBeFocused();
    await fits(page);
    await reopen();
    await toTables(page);
    await expect(page.getByText("One table has something to decide.")).toBeVisible();
    await expect(page.getByRole("region", { name: "stock" })).toBeHidden();
    await page.getByLabel("Price reads as").selectOption("number-comma");
    await page.getByLabel("When reads as").selectOption("date-dmy");
    await expect.poll(async () => (await one<{ n: string }>("SELECT draft #>> '{}' AS n FROM app.import_job WHERE workspace_id = $1", [workspaceId]))?.n ?? "").toMatch(/number-comma.*date-dmy/);
    await fits(page);
    await reopen();
    await toTables(page);
    await expect(page.getByLabel("Price reads as")).toHaveValue("number-comma");
    await expect(page.getByLabel("When reads as")).toHaveValue("date-dmy");
    const started = page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/start"));
    await startImport(page);
    expect((await started).ok()).toBe(true);
    await reopen();
    await expect(step(page, "Look it over")).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId("import-made")).toHaveText("Added 2 pages, 2 databases with 4 rows and 0 files.");
    await expect(page.getByRole("list", { name: "Worth opening" }).getByRole("link", { name: "Home" })).toBeVisible();
    const mend = page.getByRole("list", { name: "To put right by hand" });
    await expect(mend.getByRole("listitem").filter({ hasText: /image/i }).getByRole("link", { name: "Home" })).toBeVisible();
    await expect(mend).toContainText("Links between tables, formulas and totals");
    await fits(page);

    // Happy with it: back it goes, and the same files again, for the team.
    await expect(page.getByText("Happy with it?")).toBeVisible();
    await takeBack(page);
    await page.getByRole("button", { name: "Move to the trash" }).click();
    await page.getByRole("button", { name: "Import it for the team" }).click();
    await expect(page.getByRole("radio", { name: /^The team/ })).toBeChecked();
    await uploadAndRead(page, MESSY, "home.zip");
    // What was chosen for its tables needn't be chosen again (decision 0199).
    await toTables(page);
    await expect(page.getByLabel("Price reads as")).toHaveValue("number-comma");
    await expect(page.getByLabel("When reads as")).toHaveValue("date-dmy");
    await expect(page.getByText("Filled in with what was chosen the last time this export was imported.")).toBeVisible();
    await fits(page);
    await startImport(page);
    await expect(page.getByTestId("import-made")).toHaveText("Added 2 pages, 2 databases with 4 rows and 0 files.", { timeout: 60_000 });
    expect((await one<{ n: string }>("SELECT count(*) AS n FROM app.page WHERE workspace_id = $1 AND scope = 'workspace' AND trashed_at IS NULL AND kind <> 'row'", [workspaceId]))!.n).toBe("4");
    await page.getByRole("button", { name: "Invite people" }).click();
    await expect(page).toHaveURL(/\/members$/);
  });
});

test.describe("edge cases", () => {
  test("the browser's Back and Forward go between steps, and say when one is over", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await openImport(page);
    await page.getByRole("radio", { name: /^The team/ }).check();
    await page.getByRole("button", { name: "Next: your files" }).click();
    await expect(step(page, "Bring your files")).toBeVisible();
    await page.goBack();
    await expect(step(page, "Where it goes")).toBeVisible();
    await expect(page.getByRole("radio", { name: /^The team/ })).toBeChecked();
    await page.goForward();
    await expect(step(page, "Bring your files")).toBeVisible();
    // The screen's own Back is the browser's: one more press leaves the import.
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(step(page, "Where it goes")).toBeVisible();
    await uploadAndRead(page, EXPORT, "team-export.zip");
    await toTables(page);
    await page.goBack();
    await expect(step(page, "What we found")).toBeVisible();
    await page.goForward();
    await expect(step(page, "Your tables")).toBeVisible();
    await page.reload();
    await expect(step(page, "Your tables")).toBeVisible();
    await page.goBack();
    await expect(step(page, "What we found")).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId("import-past")).toContainText("its files are uploaded");
    await expect(page.getByRole("radio")).toHaveCount(0);
    await page.getByRole("button", { name: "Go to “What we found”" }).click();
    await toTables(page);
    await startImport(page);
    await expect(page.getByTestId("import-made")).toBeVisible({ timeout: 60_000 });
    // Back from the end leads to no button that would start it again.
    await page.goBack();
    await expect(page.getByTestId("import-past")).toBeVisible();
    await expect(page.getByRole("button", { name: /start the import$/i })).toHaveCount(0);
    expect((await one<{ n: string }>("SELECT count(*) AS n FROM app.import_job WHERE workspace_id = $1", [workspaceId]))!.n).toBe("1");
  });
});
