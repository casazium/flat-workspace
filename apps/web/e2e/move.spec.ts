import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, networkSwitch, newPage, newWorkspace, signIn, openSidebar } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * Moving pages (M2 PR 11c): a page moves inside another or into the reader's Private section with everything under it,
 * written on the device and uploaded; another member's app follows through PowerSync. Moving a shared page into Private
 * stops its shares in the same step. A move the server refuses is listed under "Couldn't save" with its reason.
 */

async function query<T>(text: string, values: unknown[]): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}
const placeOf = async (id: string) => (await query<{ parent: string | null; scope: string }>("SELECT parent_id AS parent, scope FROM app.page WHERE id = $1", [id]))[0];

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
const privateSection = (page: Page) => sidebar(page).getByRole("region", { name: "Private" });
const pageIdOf = (page: Page) => decodeURIComponent(new URL(page.url()).pathname.slice("/p/".length));
/** Opens a path in the app without loading the page again, as following a link inside it does. */
const visit = (page: Page, path: string) =>
  page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
async function title(page: Page, text: string) {
  await page.getByLabel("Page title").fill(text);
  await page.getByLabel("Page title").press("Enter");
  await expect(sidebar(page).getByRole("link", { name: text })).toBeVisible();
}
/** A new top-level page called `text`, saved on the server; returns its id. */
async function titledPage(page: Page, text: string): Promise<string> {
  await newPage(page);
  // The URL changes before the last page's title field goes.
  await expect(page.getByLabel("Page title")).toHaveValue("");
  await title(page, text);
  return pageIdOf(page);
}
/** A new page called `text` inside the page called `parent`; returns its id once the server has it. */
async function subpage(page: Page, parent: string, text: string): Promise<string> {
  await (await openSidebar(page)).getByRole("link", { name: parent, exact: true }).hover();
  await (await openSidebar(page)).getByRole("button", { name: `New page inside ${parent}` }).click();
  await page.waitForURL(/\/p\//);
  await expect(page.getByLabel("Page title")).toHaveValue("");
  await title(page, text);
  const id = pageIdOf(page);
  await expect.poll(() => placeOf(id), { timeout: 30_000 }).not.toBeUndefined();
  return id;
}
/** Opens the move dialog and chooses `section:parent id`, or `section:` for the top. */
async function moveTo(page: Page, place: string) {
  await page.getByRole("button", { name: "Move", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /^Move / });
  await dialog.getByLabel("Move to").selectOption(place);
  return dialog;
}
/** An owner, and Grace, a member who joined with an invite the owner made. */
async function ownerAndMember(browser: Parameters<typeof signIn>[0]) {
  const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
  const owner = await signIn(browser, invite, "Olu");
  await (await openSidebar(owner.page)).getByRole("link", { name: "Members" }).click();
  await owner.page.getByRole("button", { name: "Make an invite link" }).click();
  const url = new URL(await owner.page.getByLabel("Invite link").inputValue());
  const grace = await signIn(browser, url.pathname + url.hash, "Grace");
  return { workspaceId, owner, grace };
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a page moves inside another, and another member's sidebar follows", async ({ browser }) => {
    const { owner, grace } = await ownerAndMember(browser);
    const plan = await titledPage(owner.page, "Plan");
    await titledPage(owner.page, "Notes");
    await expect(sidebar(grace.page).getByRole("link", { name: "Notes" })).toBeVisible({ timeout: 30_000 });
    await (await moveTo(owner.page, `workspace:${plan}`)).getByRole("button", { name: "Move", exact: true }).click();
    const notes = pageIdOf(owner.page);
    await expect.poll(() => placeOf(notes), { timeout: 30_000 }).toEqual({ parent: plan, scope: "workspace" });
    // Grace's sidebar shows Notes inside Plan.
    await expect(sidebar(grace.page).locator("li", { has: grace.page.getByRole("link", { name: "Plan" }) }).getByRole("link", { name: "Notes" })).toBeVisible({ timeout: 30_000 });
  });

  test("a page and the page inside it move into Private, out of another member's sight, and back", async ({ browser }) => {
    const { owner, grace } = await ownerAndMember(browser);
    const plan = await titledPage(owner.page, "Plan");
    const steps = await subpage(owner.page, "Plan", "Steps");
    await expect(sidebar(grace.page).getByRole("link", { name: "Steps" })).toBeVisible({ timeout: 30_000 });
    await visit(owner.page, `/p/${plan}`);
    await (await moveTo(owner.page, "private:")).getByRole("button", { name: "Move", exact: true }).click();
    await expect(privateSection(owner.page).getByRole("link", { name: "Steps" })).toBeVisible();
    await expect.poll(async () => [await placeOf(plan), await placeOf(steps)], { timeout: 30_000 }).toEqual([
      { parent: null, scope: "private" },
      { parent: plan, scope: "private" },
    ]);
    await expect(sidebar(grace.page).getByRole("link", { name: "Plan" })).toHaveCount(0, { timeout: 30_000 });
    await expect(sidebar(grace.page).getByRole("link", { name: "Steps" })).toHaveCount(0);
    await (await moveTo(owner.page, "workspace:")).getByRole("button", { name: "Move", exact: true }).click();
    await expect(sidebar(grace.page).getByRole("link", { name: "Steps" })).toBeVisible({ timeout: 30_000 });
    expect(await placeOf(steps)).toEqual({ parent: plan, scope: "workspace" });
  });
});

test.describe("negative", () => {
  test("a move into Private the server refuses, made offline, is listed with the server's reason", async ({ browser }) => {
    const { owner, grace } = await ownerAndMember(browser);
    const network = await networkSwitch(owner.context);
    const plan = await titledPage(owner.page, "Plan");
    await expect(sidebar(grace.page).getByRole("link", { name: "Plan" })).toBeVisible({ timeout: 30_000 });
    await network.off();
    await (await moveTo(owner.page, "private:")).getByRole("button", { name: "Move", exact: true }).click();
    await expect(privateSection(owner.page).getByRole("link", { name: "Plan" })).toBeVisible();
    // Meanwhile, before the move reaches the server, Grace makes a page inside Plan.
    await subpage(grace.page, "Plan", "Grace's notes");
    await network.on();
    const list = owner.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("Moving “Plan” into Private", { timeout: 30_000 });
    await expect(list).toContainText("Only pages you made, with nothing under them made by others, move into your Private section.");
    // The server's copy replaces the device's: Plan is back in the workspace.
    await expect(sidebar(owner.page).getByRole("link", { name: "Grace's notes" })).toBeVisible({ timeout: 30_000 });
    expect(await placeOf(plan)).toEqual({ parent: null, scope: "workspace" });
  });

  test("a page someone else made can't go into Private, and the dialog says why", async ({ browser }) => {
    const { owner, grace } = await ownerAndMember(browser);
    await titledPage(owner.page, "Plan");
    await titledPage(grace.page, "Grace's page");
    await (await openSidebar(owner.page)).getByRole("link", { name: "Grace's page" }).click({ timeout: 30_000 });
    await owner.page.getByRole("button", { name: "Move", exact: true }).click();
    const dialog = owner.page.getByRole("dialog", { name: "Move “Grace's page”" });
    await expect(dialog.getByText("It can't go into Private: only pages you made, with no pages others made inside them, can go there.")).toBeVisible();
    await expect(dialog.locator("option", { hasText: "Top of Private" })).toBeDisabled();
  });
});

test.describe("edge cases", () => {
  test("moving a shared page into Private stops its shares in the same step", async ({ browser }) => {
    const { owner } = await ownerAndMember(browser);
    const plan = await titledPage(owner.page, "Plan");
    await (await openSidebar(owner.page)).getByRole("link", { name: "Members" }).click();
    await owner.page.getByLabel("Invite as").selectOption("guest");
    await owner.page.getByRole("button", { name: "Make an invite link" }).click();
    const url = new URL(await owner.page.getByLabel("Invite link").inputValue());
    const gus = await signIn(browser, url.pathname + url.hash, "Gus");
    await expect(owner.page.getByRole("list", { name: "Members" })).toContainText("Gus", { timeout: 30_000 });
    await visit(owner.page, `/p/${plan}`);
    await owner.page.getByRole("button", { name: "Share" }).click();
    await owner.page.getByRole("dialog", { name: "Share “Plan”" }).getByRole("button", { name: "Share", exact: true }).click();
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toBeVisible({ timeout: 30_000 });
    // Done sharing: on a phone the dialog covers the page's Move.
    await owner.page.getByRole("dialog", { name: "Share “Plan”" }).getByRole("button", { name: "Done" }).click();
    const dialog = await moveTo(owner.page, "private:");
    await expect(dialog.getByRole("note")).toContainText("Moving it into Private stops sharing it.");
    await dialog.getByRole("button", { name: "Stop sharing and move" }).click();
    await expect.poll(() => placeOf(plan), { timeout: 30_000 }).toEqual({ parent: null, scope: "private" });
    expect(await query("SELECT 1 FROM app.page_share WHERE page_id = $1", [plan])).toEqual([]);
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toHaveCount(0, { timeout: 30_000 });
    await expect(owner.page.getByRole("region", { name: "Couldn't save" })).toHaveCount(0);
  });
});
