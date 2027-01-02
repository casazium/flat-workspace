import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import pg from "pg";
import { editor, newPage, newWorkspace, openScreen, signIn } from "../e2e/helpers.ts";
import { hasRead, importZip, openImport, pickZip, startImport } from "../e2e/imports.ts";
import { E2E_DATABASE_URL, E2E_STORAGE } from "../e2e/stack.ts";
import { benchExport, FOLDERS, IMAGES, PAGES, ROWS, STATUSES } from "./import-export.ts";

/**
 * The M4 plan's import targets on the real stack (M4 PR 5): an export of 1,000 pages, 200 images and a 10,000-row
 * CSV imports in under 2 minutes end to end, through the import screen; another member's typing still reaches a third
 * member while it runs; and a new device's first sync of the imported workspace takes about as long as one of the
 * same rows written straight to Postgres, so the import leaves no churn behind. Times are taken in Node; the page is
 * polled on animation frames. `pnpm --filter @workspace/web bench:import`. Chromium only: the work is the server's.
 */

const SAMPLES = Number(process.env["BENCH_SAMPLES"] ?? 10);
const FRESH = Number(process.env["BENCH_RUNS"] ?? 4);

async function sql<T = unknown>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

/**
 * Operations against live rows in the bucket every member of `workspaceId` downloads, from PowerSync's storage, as
 * compaction.ts measures them: a new device downloads every operation, so many more than rows is churn it pays for.
 */
async function bucketOps(workspaceId: string): Promise<{ operations: number; liveRows: number }> {
  const url = new URL(E2E_DATABASE_URL);
  url.pathname = `/${E2E_STORAGE}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const [row] = (
      await client.query<{ operations: string; live: string }>(
        `WITH ops AS (
           SELECT bucket_name, op_id, op, table_name, row_id FROM powersync.bucket_data
            WHERE group_id = (SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE' ORDER BY id DESC LIMIT 1) AND bucket_name = '1#member_workspaces|0' || jsonb_build_array($1::text)::text
         ), latest AS (
           SELECT DISTINCT ON (bucket_name, table_name, row_id) op FROM ops WHERE op IN ('PUT', 'REMOVE') ORDER BY bucket_name, table_name, row_id, op_id DESC
         )
         SELECT (SELECT count(*) FROM ops) AS operations, (SELECT count(*) FROM latest WHERE op = 'PUT') AS live`,
        [workspaceId],
      )
    ).rows;
    return { operations: Number(row?.operations ?? 0), liveRows: Number(row?.live ?? 0) };
  } finally {
    await client.end();
  }
}

const percentile = (values: readonly number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
};
const summary = (values: readonly number[]) => `median ${percentile(values, 50)} ms, p95 ${percentile(values, 95)} ms (${values.length} samples)`;

/** Milliseconds from typing a new word on one page until it shows on the other. */
async function edit(typist: Page, watcher: Page, n: number): Promise<number> {
  const word = `w${n}x${randomBytes(2).toString("hex")} `;
  const started = Date.now();
  await typist.keyboard.type(word, { delay: 0 });
  await watcher.waitForFunction((w) => document.querySelector(".editor .ProseMirror")?.textContent?.includes(w.trim()) === true, word, { polling: "raf", timeout: 30_000 });
  return Date.now() - started;
}

/** Milliseconds for a new device of `state`'s member to open `databaseId` with every row counted. */
async function firstSync(browser: Browser, state: Awaited<ReturnType<BrowserContext["storageState"]>>, databaseId: string, rows: number, table?: number[]): Promise<number> {
  const context = await browser.newContext({ storageState: state, extraHTTPHeaders: { "x-real-ip": `10.${randomBytes(3).join(".")}` } });
  try {
    const page = await context.newPage();
    const started = Date.now();
    await page.goto(`/p/${databaseId}`);
    await page.waitForFunction(() => document.querySelector('[role="grid"][aria-label="Rows"]') !== null, null, { polling: "raf", timeout: 300_000 });
    table?.push(Date.now() - started);
    await page.waitForFunction((count) => document.querySelector('[role="grid"][aria-label="Rows"]')?.getAttribute("aria-rowcount") === String(count + 1), rows, {
      polling: "raf",
      timeout: 300_000,
    });
    return Date.now() - started;
  } finally {
    await context.close();
  }
}

/**
 * The same pages and rows the export makes, written straight to Postgres, for the first-sync comparison: 1,011 pages,
 * and a database whose 10,000 rows have the import's five columns besides the name, with the same values.
 * `scattered` gives the rows ids in no order, as rows people add have.
 */
async function seedLike(workspaceId: string, scattered = false): Promise<string> {
  const rowId = scattered ? "'p' || left(md5($2 || n), 22)" : "$2 || '_' || n";
  const database = `pb_${workspaceId}_ledger`;
  const id = (name: string) => `p_bench_${name}_${randomBytes(9).toString("hex")}`;
  const p = { amount: id("amount"), when: id("when"), status: id("status"), done: id("done"), link: id("link") };
  const base = { version: 0, deletedAt: null };
  await sql(
    `INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key)
     SELECT $1 || '_p' || n, $1, NULL, 'workspace', 'page', 'Page ' || n, 'b' || lpad(n::text, 5, '0') FROM generate_series(1, $2::int) n`,
    [workspaceId, PAGES + FOLDERS + 1],
  );
  await sql(`INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key) VALUES ($2, $1, NULL, 'workspace', 'database', 'ledger', 'a1')`, [workspaceId, database]);
  const properties = [
    { ...base, id: p.amount, name: "Amount", type: "number", format: "plain" },
    { ...base, id: p.when, name: "When", type: "date" },
    { ...base, id: p.status, name: "Status", type: "select", options: STATUSES.map((name) => ({ id: `o_${name.toLowerCase()}`, name })) },
    { ...base, id: p.done, name: "Done", type: "checkbox" },
    { ...base, id: p.link, name: "Link", type: "url" },
  ];
  for (const [i, property] of properties.entries()) {
    await sql(`INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, 'workspace', $4, $5)`, [property.id, database, workspaceId, `a${i}`, JSON.stringify(property)]);
  }
  const view = `v_${database}`;
  await sql(`INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ($1, $2, $3, 'workspace', 'a0', $4)`, [
    view,
    database,
    workspaceId,
    JSON.stringify({ id: view, databaseId: database, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] }),
  ]);
  await sql(
    `INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key)
     SELECT ${rowId}, $1, $2, 'workspace', 'row', 'Entry ' || lpad(n::text, 5, '0'), 'a' || lpad(n::text, 5, '0') FROM generate_series(1, $3::int) n`,
    [workspaceId, database, ROWS],
  );
  await sql(
    `INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells)
     SELECT ${rowId}, $2, $1, 'workspace', jsonb_build_object(
       $4::text, (n * 7919) % $3::int,
       $5::text, '2026-' || lpad((n % 12 + 1)::text, 2, '0') || '-' || lpad((n % 28 + 1)::text, 2, '0'),
       $6::text, 'o_' || lower(($9::text[])[n % 5 + 1]),
       $7::text, n % 3 = 0,
       $8::text, 'https://example.com/entries/' || n)
     FROM generate_series(1, $3::int) n`,
    [workspaceId, database, ROWS, p.amount, p.when, p.status, p.done, p.link, STATUSES],
  );
  return database;
}

test("an export of 1,000 pages, 200 images and a 10,000-row CSV imports in under 2 minutes", async ({ browser }, info) => {
  test.skip(info.project.name !== "chromium", "the import's work is the server's; one browser is enough");
  const zip = Buffer.from(benchExport());
  const { workspaceId, invite } = newWorkspace();
  const ada = await signIn(browser, invite, "Ada");
  const ben = await signIn(browser, invite, "Ben");
  const cy = await signIn(browser, invite, "Cy");

  // Ben writes on a page Cy has open: their edits are timed before and during the import.
  const path = await newPage(ben.page);
  await editor(ben.page).click();
  await cy.page.goto(path);
  await editor(cy.page).waitFor();
  const before: number[] = [];
  for (let i = 0; i < SAMPLES; i++) before.push(await edit(ben.page, cy.page, i));

  // The import, end to end: upload, read, start, and the result on screen.
  const page = ada.page;
  const started = Date.now();
  await openImport(page);
  await pickZip(page, zip, "handbook.zip");
  await page.getByRole("button", { name: "Upload and read" }).click();
  await hasRead(page, 120_000);
  const read = Date.now() - started;
  await startImport(page);
  const writing = Date.now();
  let finished = 0;
  const done = expect(page.getByTestId("import-made"))
    .toHaveText(new RegExp(`^Added [\\d,]+ pages, 1 database with ${ROWS.toLocaleString("en-US")} rows and ${IMAGES} files\\.$`), { timeout: 600_000 })
    .then(() => {
      finished = Date.now();
    });
  const during: number[] = [];
  for (let i = 0; finished === 0; i++) {
    during.push(await edit(ben.page, cy.page, SAMPLES + i));
    await new Promise((r) => setTimeout(r, 200));
  }
  await done;
  const total = finished - started;

  // A new device: a member's session in a fresh browser, timed to the imported database with every row; then the same
  // for a workspace whose pages and rows were written straight to Postgres. The first run of each warms the stack up.
  const [{ id: imported } = { id: "" }] = await sql<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND kind = 'database'", [workspaceId]);
  const [job] = await sql<{ ms: number }>("SELECT extract(epoch FROM finished_at - created_at) * 1000 AS ms FROM app.import_job WHERE workspace_id = $1", [workspaceId]);
  const importedOps = await bucketOps(workspaceId);
  // A member who joins after the import, as Dee joins the other workspace, so neither device has opened anything.
  const eve = await signIn(browser, invite, "Eve");
  const eveState = await eve.context.storageState();
  await eve.context.close();
  const afterImport: number[] = [];
  const afterImportTable: number[] = [];
  for (let i = 0; i < FRESH; i++) afterImport.push(await firstSync(browser, eveState, imported, ROWS, afterImportTable));

  const seeded = newWorkspace();
  const database = await seedLike(seeded.workspaceId);
  const dee = await signIn(browser, seeded.invite, "Dee");
  const deeState = await dee.context.storageState();
  await dee.context.close();
  const straight: number[] = [];
  const straightTable: number[] = [];
  for (let i = 0; i < FRESH; i++) straight.push(await firstSync(browser, deeState, database, ROWS, straightTable));
  const straightOps = await bucketOps(seeded.workspaceId);
  const ratio = (o: { operations: number; liveRows: number }) => `${o.operations} operations for ${o.liveRows} live rows (${(o.operations / Math.max(o.liveRows, 1)).toFixed(2)} per row)`;

  const lines = [
    `Import of ${PAGES} pages in ${FOLDERS} folders, ${IMAGES} images and a ${ROWS}-row CSV (${(zip.length / 1e6).toFixed(1)} MB):`,
    `  upload and read: ${read} ms`,
    `  writing, start to result on screen: ${finished - writing} ms (the job's own record: ${Math.round(job?.ms ?? NaN)} ms)`,
    `  end to end: ${total} ms (target: under 120,000 ms)`,
    `Another member's edit reaching a third member:`,
    `  before the import: ${summary(before)}`,
    `  during the import: ${summary(during)}`,
    `A new device opening the 10,000-row database, first sync included (first run not counted):`,
    `  after the import: ${summary(afterImport.slice(1))}; the table on screen: ${summary(afterImportTable.slice(1))}`,
    `  same rows written straight to Postgres: ${summary(straight.slice(1))}; the table on screen: ${summary(straightTable.slice(1))}`,
    `What a new member's device downloads (the workspace's bucket, before any compaction):`,
    `  after the import: ${ratio(importedOps)}`,
    `  written straight to Postgres: ${ratio(straightOps)}`,
  ];
  console.log(lines.join("\n"));
  await info.attach("import-bench.txt", { body: lines.join("\n"), contentType: "text/plain" });

  expect(total).toBeLessThan(120_000);
  // Typing stays live: a few seconds at worst, while the import holds the server.
  expect(percentile(during, 95)).toBeLessThan(3_000);
  // The import leaves little churn for a new device: close to one operation per row.
  expect(importedOps.operations / importedOps.liveRows).toBeLessThan(1.5);
});

test("a workspace of ours with a 10,000-row database, exported and imported into another", async ({ browser }, info) => {
  test.skip(info.project.name !== "chromium", "the import's work is the server's; one browser is enough");
  const from = newWorkspace(false, "From", "owner");
  await seedLike(from.workspaceId, true);
  const olive = await signIn(browser, from.invite, "Olive");
  await openScreen(olive.page, "Export");
  await olive.page.getByRole("button", { name: "Export workspace" }).click();
  const link = olive.page.getByRole("link", { name: /^Download \(/ });
  await expect(link).toBeVisible({ timeout: 60_000 });
  const [download] = await Promise.all([olive.page.waitForEvent("download"), link.click()]);
  const zip = await readFile(await download.path());
  await olive.context.close();

  const to = newWorkspace(false, "To", "owner");
  const nina = await signIn(browser, to.invite, "Nina");
  const started = Date.now();
  await importZip(nina.page, zip, "ours.zip");
  const total = Date.now() - started;
  await nina.context.close();
  const [{ id: imported } = { id: "" }] = await sql<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND kind = 'database'", [to.workspaceId]);
  const eve = await signIn(browser, to.invite, "Eve");
  const state = await eve.context.storageState();
  await eve.context.close();
  const times: number[] = [];
  for (let i = 0; i < FRESH; i++) times.push(await firstSync(browser, state, imported, ROWS));
  const lines = [
    `An export of ours with a ${ROWS}-row database (${(zip.length / 1e6).toFixed(1)} MB):`,
    `  imported into another workspace, upload to result: ${total} ms`,
    `  a new device opening the database, first sync included (first run not counted): ${summary(times.slice(1))}`,
  ];
  console.log(lines.join("\n"));
  await info.attach("import-ours-bench.txt", { body: lines.join("\n"), contentType: "text/plain" });
});
