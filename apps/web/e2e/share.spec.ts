import { expect, test } from "@playwright/test";
import { closeContexts, newWorkspace, signIn, openSidebar } from "./helpers.ts";
import { ownerAndGuest, query, sharesOf, shareWithGus, sidebar, visit } from "./sharing.ts";

/**
 * The share dialog (M2 PR 11b): a member shares a workspace page with a guest at view or edit; the share is written on
 * the device, reaches apps/server through the upload queue, and the page reaches the guest's app through PowerSync.
 * Stopping takes it away again. What the server refuses is listed under "Couldn't save".
 */

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("an owner shares a page with a guest, who then sees it, and changes them to edit", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toHaveCount(0);
    const dialog = await shareWithGus(owner.page, "view");
    await expect.poll(() => sharesOf(planId), { timeout: 30_000 }).toEqual([{ email: gus.email, level: "view" }]);
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toBeVisible({ timeout: 30_000 });
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click();
    await expect(gus.page.getByLabel("Page title")).toHaveValue("Plan");
    // Guests don't share.
    await expect(gus.page.getByRole("button", { name: "Share" })).toHaveCount(0);
    await dialog.getByLabel("Access for Gus").selectOption("edit");
    await expect.poll(() => sharesOf(planId), { timeout: 30_000 }).toEqual([{ email: gus.email, level: "edit" }]);
  });
});

test.describe("negative", () => {
  test("a Private page has no Share button", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await (await openSidebar(owner.page)).getByRole("button", { name: "New private page" }).click();
    await expect(owner.page.getByText("Private: only you can see this page.")).toBeVisible();
    await expect(owner.page.getByRole("button", { name: "Move to trash" })).toBeVisible();
    await expect(owner.page.getByRole("button", { name: "Share" })).toHaveCount(0);
  });

  test("a share the server refuses, made offline, is listed under \"Couldn't save\" with the reason", async ({ browser }) => {
    const { workspaceId, owner, network, gus, planId } = await ownerAndGuest(browser);
    await network.off();
    await shareWithGus(owner.page, "edit");
    // Meanwhile Gus leaves on the server, so there is no guest to share with.
    await query(`UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = (SELECT id FROM auth."user" WHERE email = $2)`, [workspaceId, gus.email]);
    await network.on();
    const list = owner.page.getByRole("region", { name: "Couldn't save" });
    // Gus's membership has left the device too, so the list can't name him.
    await expect(list).toContainText("Sharing “Plan” with someone (can edit)", { timeout: 30_000 });
    await expect(list).toContainText("The page is Private, or they aren't in the workspace any more.");
    expect(await sharesOf(planId)).toEqual([]);
  });
});

test.describe("edge cases", () => {
  test("sharing a page shares the pages inside it, and stopping takes both away from the guest's open app", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    // The add button shows on hovering its row.
    await (await openSidebar(owner.page)).getByRole("link", { name: "Plan" }).hover();
    await (await openSidebar(owner.page)).getByRole("button", { name: "New page inside Plan" }).click();
    await owner.page.waitForURL((u) => !u.pathname.endsWith(planId));
    await owner.page.getByLabel("Page title").fill("Steps");
    await owner.page.getByLabel("Page title").press("Enter");
    await expect(sidebar(owner.page).getByRole("link", { name: "Steps" })).toBeVisible();
    const stepsPath = new URL(owner.page.url()).pathname;
    await visit(owner.page, `/p/${planId}`);
    const dialog = await shareWithGus(owner.page, "view");
    await expect(sidebar(gus.page).getByRole("link", { name: "Steps" })).toBeVisible({ timeout: 30_000 });
    // The page inside shows the share from above, which is changed on Plan.
    await visit(owner.page, stepsPath);
    await owner.page.getByRole("button", { name: "Share" }).click();
    await expect(owner.page.getByRole("list", { name: "Shared through pages above" })).toHaveText("Gus can view, through “Plan”");
    await visit(owner.page, `/p/${planId}`);
    await owner.page.getByRole("button", { name: "Share" }).click();
    await dialog.getByRole("button", { name: "Stop sharing with Gus" }).click();
    await expect.poll(() => sharesOf(planId), { timeout: 30_000 }).toEqual([]);
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toHaveCount(0, { timeout: 30_000 });
    await expect(sidebar(gus.page).getByRole("link", { name: "Steps" })).toHaveCount(0);
  });
});
