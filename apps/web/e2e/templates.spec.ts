import { expect, test } from "@playwright/test";
import { closeContexts, editor, newWorkspace, signIn, openSidebar } from "./helpers.ts";
import { ownerAndGuest, pageIdOf, query, sidebar } from "./sharing.ts";

/**
 * Templates end to end (M1b PR 4; docs/design/m1b-workspace.md, "Templates"): an empty workspace offers them first; a
 * copy is made by the server as the member, with its databases, rows and links, and opens; a lost answer tried again
 * makes no second copy; offline, only a blank page is offered; guests are offered none.
 */
test.afterEach(closeContexts);

const titled = (workspaceId: string, title: string) => query<{ id: string; scope: string }>("SELECT id, scope FROM app.page WHERE workspace_id = $1 AND title = $2", [workspaceId, title]);

test.describe("positive", () => {
  test("an empty workspace offers the templates first; Project tracker arrives whole, linked and counted, and opens", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    const start = page.getByRole("region", { name: "Start a page" });
    await expect(start.getByRole("button", { name: /^Blank page/ })).toBeVisible();
    await start.getByRole("button", { name: /^Project tracker/ }).click();
    await page.waitForURL(/\/p\//);
    await expect(page.getByLabel("Page title")).toHaveValue("Project tracker", { timeout: 30_000 });
    await expect(editor(page)).toContainText("Each project lists its tasks");
    const top = pageIdOf(page);
    // Two databases inside it, their rows, and the tasks linked to their projects both ways.
    const rows = await query<{ title: string; kind: string }>("SELECT title, kind FROM app.page WHERE parent_id = $1 ORDER BY sort_key", [top]);
    expect(rows).toEqual([
      { title: "Projects", kind: "database" },
      { title: "Tasks", kind: "database" },
    ]);
    const edges = await query<{ n: string }>("SELECT count(*) AS n FROM app.relation_edge e JOIN app.page d ON d.id = e.database_id WHERE d.parent_id = $1", [top]);
    expect(Number(edges[0]!.n)).toBe(8);
    // The database opens from the page's link, with its rows and each project's count of tasks.
    await editor(page).getByText("Projects", { exact: true }).click();
    await expect(page.getByRole("grid").or(page.getByRole("table")).first()).toContainText("New website", { timeout: 30_000 });
    await expect(page.getByRole("grid").or(page.getByRole("table")).first()).toContainText("3");
  });

  test("a template from the sidebar goes into Private, with the day it was made", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    await (await openSidebar(page)).getByRole("button", { name: "+ From a template" }).click();
    const dialog = page.getByRole("dialog", { name: "Start a page" });
    await dialog.getByLabel("Put it in").selectOption({ label: "Private (only you)" });
    await dialog.getByRole("button", { name: /^Meeting notes/ }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Meeting notes", { timeout: 30_000 });
    await expect(editor(page).getByRole("heading", { name: "Agenda" })).toBeVisible();
    expect(await titled(workspaceId, "Meeting notes")).toEqual([{ id: pageIdOf(page), scope: "private" }]);
    await expect(page.getByRole("region", { name: "Private" }).getByRole("link", { name: "Meeting notes" })).toBeVisible();
  });
});

test.describe("negative", () => {
  test("offline, the templates are off and say why, and a blank page still works", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { context, page } = await signIn(browser, invite, "Ada");
    await expect(page.getByRole("region", { name: "Start a page" })).toBeVisible();
    await context.setOffline(true);
    const start = page.getByRole("region", { name: "Start a page" });
    await expect(start.getByRole("button", { name: /^Task board/ })).toBeDisabled();
    await expect(start.getByRole("note")).toHaveText("Templates need a connection to the server. A blank page works offline.");
    await start.getByRole("button", { name: /^Blank page/ }).click();
    await page.waitForURL(/\/p\//);
    // On the device at once; apps/sync opens its text once the server has it, as for New page (writes.spec.ts).
    await expect(page.getByRole("status").filter({ hasText: "Saving the new page" })).toBeVisible();
    await context.setOffline(false);
    await expect(editor(page)).toBeVisible({ timeout: 60_000 });
  });

  test("a guest is offered no templates", async ({ browser }) => {
    const { gus } = await ownerAndGuest(browser);
    await expect(sidebar(gus.page)).toBeVisible();
    await expect(gus.page.getByRole("button", { name: "+ From a template" })).toHaveCount(0);
    await expect(gus.page.getByRole("region", { name: "Start a page" })).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("an answer lost on the way back, tried again, opens the copy the server made, and only that one", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't route the app's requests (as in offline.spec.ts); the picker's tests cover the retry");
    const { workspaceId, invite } = newWorkspace();
    const { page } = await signIn(browser, invite, "Ada");
    let lost = 0;
    // The first request reaches the server and is written; its answer is lost, and a proxy's 503 comes back instead.
    // (A 503, not a dropped connection: Playwright's WebKit lets the real answer through after route.fetch.)
    await page.route("**/api/templates", async (route) => {
      if (lost++ > 0) return route.continue();
      await route.fetch();
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "the gateway timed out" }) });
    });
    const start = page.getByRole("region", { name: "Start a page" });
    await start.getByRole("button", { name: /^Decision log/ }).click();
    await expect(start.getByRole("alert")).toContainText("Decision log wasn't copied. The server had a problem.");
    await expect.poll(() => titled(workspaceId, "Decision log")).toHaveLength(1);
    await start.getByRole("button", { name: "Try again" }).click();
    await page.waitForURL(/\/p\//);
    const copies = await titled(workspaceId, "Decision log");
    expect(copies).toHaveLength(1);
    expect(pageIdOf(page)).toBe(copies[0]!.id);
    await expect(page.getByRole("grid").or(page.getByRole("table")).first()).toContainText("Keep meeting notes in the workspace", { timeout: 30_000 });
  });
});
