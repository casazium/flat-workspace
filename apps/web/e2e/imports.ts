import { expect, type Page } from "@playwright/test";
import { openScreen } from "./helpers.ts";

/** The import screen's steps (decision 0198), as a member goes through them. */

export const openImport = async (page: Page) => {
  await openScreen(page, "Import");
  await page.getByRole("heading", { name: "Import", exact: true }).waitFor();
};
export const step = (page: Page, name: "Where it goes" | "Bring your files" | "What we found" | "Your tables" | "Moving" | "Look it over") => page.getByRole("heading", { level: 2, name, exact: true });

/** From the first step: who the pages are for, then the files, up to the upload. */
export async function pickZip(page: Page, buffer: Buffer, name: string, who: "Just me" | "The team" = "The team"): Promise<void> {
  await page.getByRole("radio", { name: new RegExp(`^${who}`) }).check();
  await page.getByRole("button", { name: "Next: your files" }).click();
  await page.getByTestId("import-files").setInputFiles({ name, mimeType: "application/zip", buffer });
}

const tables = (page: Page) => page.getByRole("button", { name: "Next: your tables" });
/** Waits until the server has read the files: there's a way on from what was found. */
export async function hasRead(page: Page, timeout = 60_000): Promise<void> {
  await expect(tables(page).or(page.getByRole("button", { name: "Start the import" }))).toBeVisible({ timeout });
}

/** Picks the ZIP, uploads it, and waits until it's read. */
export async function uploadAndRead(page: Page, buffer: Buffer, name: string, who: "Just me" | "The team" = "The team"): Promise<void> {
  await pickZip(page, buffer, name, who);
  await expect(page.getByLabel(/Name of this export/)).toHaveValue(name.replace(/\.zip$/, ""));
  await page.getByRole("button", { name: "Upload and read" }).click();
  await hasRead(page);
}

/** On to the tables, whether or not any has something to decide. */
export async function toTables(page: Page): Promise<void> {
  await tables(page).or(page.getByRole("button", { name: "See how your tables will read" })).click();
  await expect(step(page, "Your tables")).toBeVisible();
}

/** Starts it, by way of the tables where one has something to decide. */
export async function startImport(page: Page): Promise<void> {
  const start = page.getByRole("button", { name: /start the import$/i });
  await expect(tables(page).or(start)).toBeVisible({ timeout: 30_000 });
  if (await tables(page).isVisible()) await toTables(page);
  await start.click();
}

/** The whole way, as it comes. */
export async function importZip(page: Page, buffer: Buffer, name = "team.zip"): Promise<void> {
  await openImport(page);
  await uploadAndRead(page, buffer, name);
  await startImport(page);
  await expect(page.getByTestId("import-made")).toBeVisible({ timeout: 60_000 });
}
