import { expect, type Page } from "@playwright/test";
import pg from "pg";
import { E2E_DATABASE_URL } from "./stack.ts";

/** Helpers for the database specs (M3 PR 3 and 4): Postgres reads, the table, and a database with a Status select. */

/** The first row `text` returns from the e2e database, or undefined. */
export async function one<T>(text: string, values: unknown[]): Promise<T | undefined> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows[0] as T | undefined;
  } finally {
    await client.end();
  }
}

export const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
export const grid = (page: Page) => page.getByRole("grid", { name: "Rows" });
export const pageIdOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice("/p/".length));
export const cellsOf = async (rowId: string) => (await one<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE id = $1", [rowId]))?.cells;

/** Makes a database with one row and a select named Status, and returns its id and the row's. */
export async function tableWithStatus(page: Page): Promise<{ databaseId: string; rowId: string }> {
  // From a page already open, the address changes from one /p/ path to another.
  const before = page.url();
  await page.getByRole("button", { name: "+ New database" }).click();
  await page.waitForURL((u) => u.href !== before && u.pathname.startsWith("/p/"));
  const databaseId = pageIdOf(page);
  await grid(page).waitFor();
  await page.getByRole("button", { name: "+ New row" }).click();
  await expect(grid(page).getByRole("rowheader")).toHaveCount(1);
  await page.keyboard.type("First");
  await page.keyboard.press("Enter");
  await expect(grid(page).getByRole("rowheader")).toHaveText(/First/);
  await page.getByRole("button", { name: "Add a property" }).click();
  const adding = page.getByRole("dialog", { name: "New property" });
  await adding.getByLabel("Name").fill("Status");
  await adding.getByLabel("Type").selectOption("select");
  await adding.getByRole("button", { name: "Add property" }).click();
  const status = page.getByRole("dialog", { name: "Property Status" });
  await expect(status.getByRole("region", { name: "Options" })).toBeVisible();
  await status.getByRole("button", { name: "Close" }).click();
  const rowId = (await waitForRow(databaseId)).id;
  return { databaseId, rowId };
}
export async function waitForRow(databaseId: string): Promise<{ id: string }> {
  let found: { id: string } | undefined;
  await expect.poll(async () => (found = await one<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1 AND kind = 'row'", [databaseId])), { timeout: 30_000 }).toBeTruthy();
  return found!;
}
