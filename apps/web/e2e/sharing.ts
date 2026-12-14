import { expect, type Page } from "@playwright/test";
import pg from "pg";
import { networkSwitch, newPage, newWorkspace, signIn, openSidebar } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/** Steps the sharing specs share (M2 PRs 11b and 11d): an owner, a guest who joined by invite, and shares between them. */

export async function query<T>(text: string, values: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}
export const sharesOf = (pageId: string) =>
  query<{ email: string; level: string }>(`SELECT u.email, s.level FROM app.page_share s JOIN auth."user" u ON u.id = s.user_id WHERE s.page_id = $1 ORDER BY u.email`, [pageId]);

export const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
export const pageIdOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice("/p/".length));
/** Opens a path in the app without loading the page again, as following a link inside it does. */
export const visit = (page: Page, path: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);

/** The owner makes a page called `title`, saved on the server, and returns its id. */
export async function titledPage(owner: Page, title: string): Promise<string> {
  await newPage(owner);
  // The URL changes before the last page's title field goes.
  await expect(owner.getByLabel("Page title")).toHaveValue("");
  await owner.getByLabel("Page title").fill(title);
  await owner.getByLabel("Page title").press("Enter");
  await expect(sidebar(owner).getByRole("link", { name: title })).toBeVisible();
  return pageIdOf(owner);
}
/** The owner makes an invite link for `role` on the members screen; returns its path. */
export async function inviteFrom(owner: Page, role: "owner" | "admin" | "member" | "guest"): Promise<string> {
  await (await openSidebar(owner)).getByRole("link", { name: "Members" }).click();
  await owner.getByLabel("Invite as").selectOption(role);
  await owner.getByRole("button", { name: "Make an invite link" }).click();
  const url = new URL(await owner.getByLabel("Invite link").inputValue());
  return url.pathname + url.hash;
}

/**
 * An owner with a page called "Plan", and Gus, a guest who joined with an invite the owner made. `gusBefore` runs on
 * Gus's page before it loads anything, as `signIn`'s `before` does.
 */
export async function ownerAndGuest(browser: Parameters<typeof signIn>[0], gusBefore?: Parameters<typeof signIn>[4]) {
  const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
  const owner = await signIn(browser, invite, "Olu");
  const network = await networkSwitch(owner.context);
  const planId = await titledPage(owner.page, "Plan");
  await (await openSidebar(owner.page)).getByRole("link", { name: "Members" }).click();
  await owner.page.getByLabel("Invite as").selectOption("guest");
  await owner.page.getByRole("button", { name: "Make an invite link" }).click();
  const url = new URL(await owner.page.getByLabel("Invite link").inputValue());
  const gus = await signIn(browser, url.pathname + url.hash, "Gus", undefined, gusBefore);
  await expect(owner.page.getByRole("list", { name: "Members" })).toContainText("Gus", { timeout: 30_000 });
  await visit(owner.page, `/p/${planId}`);
  return { workspaceId, owner, network, gus, planId };
}
export async function shareWithGus(owner: Page, level: "view" | "comment" | "edit") {
  return shareWith(owner, "Gus", level);
}
/** Shares the open page, "Plan", with a guest by name, and leaves the dialog open. */
export async function shareWith(owner: Page, guest: string, level: "view" | "comment" | "edit") {
  const dialog = owner.getByRole("dialog", { name: "Share “Plan”" });
  if (!(await dialog.isVisible())) await owner.getByRole("button", { name: "Share" }).click();
  await dialog.getByLabel("Guest").selectOption({ label: guest });
  await dialog.getByLabel("Access", { exact: true }).selectOption(level);
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByLabel(`Access for ${guest}`)).toHaveValue(level);
  return dialog;
}
