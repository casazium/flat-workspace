import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, newWorkspace, openSidebar, signIn } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * Paying (M7 PR 2; decision 0089), against the Stripe stand-in: an owner on Free buys Starter through "Checkout",
 * comes back to the plan screen, which shows Starter once the stand-in's signed events reach the API server, and then
 * cancels in the "portal", ending on Free with nothing deleted. An admin sees the plan but no buttons.
 */
async function planRow(workspaceId: string): Promise<{ plan: string; source: string; stripe_status: string | null } | undefined> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query("SELECT plan, source, stripe_status FROM app.workspace_plan WHERE workspace_id = $1", [workspaceId])).rows[0];
  } finally {
    await client.end();
  }
}
const toBilling = async (page: Page) => (await openSidebar(page)).getByRole("link", { name: "Billing" }).click();
const plan = (page: Page) => page.getByRole("region", { name: /^Billing for/ });

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("an owner on Free buys Starter through Checkout and then cancels it in the portal", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Billing", "owner", "free");
    const owner = await signIn(browser, invite, "Pia");
    await toBilling(owner.page);
    await expect(plan(owner.page)).toContainText("is on Free");
    await owner.page.getByRole("button", { name: "Upgrade to Starter, $39 a month" }).click();
    await expect(owner.page.getByRole("heading", { name: "Pay for flat_starter_monthly" })).toBeVisible();
    await owner.page.getByRole("link", { name: "Pay" }).click();
    await owner.page.waitForURL(/\/plan\?checkout=done$/);
    await expect(plan(owner.page)).toContainText("is on Starter", { timeout: 20_000 });
    await expect(plan(owner.page)).toContainText(/Renews on /);
    expect(await planRow(workspaceId)).toEqual({ plan: "starter", source: "stripe", stripe_status: "active" });

    await owner.page.getByRole("button", { name: "Manage billing" }).click();
    await owner.page.getByRole("link", { name: "End the period" }).click();
    await owner.page.waitForURL(/\/plan$/);
    await expect(plan(owner.page)).toContainText("is on Free", { timeout: 20_000 });
    await expect(plan(owner.page)).toContainText("The subscription has ended");
    expect(await planRow(workspaceId)).toEqual({ plan: "free", source: "stripe", stripe_status: "canceled" });
  });
});

test.describe("negative", () => {
  test("an admin sees the plan but can't buy", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Billing", "owner", "free");
    const owner = await signIn(browser, invite, "Ola");
    await (await openSidebar(owner.page)).getByRole("link", { name: "Members" }).click();
    await owner.page.getByLabel("Invite as").selectOption("admin");
    await owner.page.getByRole("button", { name: "Make an invite link" }).click();
    const link = new URL(await owner.page.getByLabel("Invite link").inputValue());
    const admin = await signIn(browser, link.pathname + link.hash, "Ade");
    await toBilling(admin.page);
    await expect(plan(admin.page)).toContainText("Only owners change the plan.");
    await expect(plan(admin.page).getByRole("button")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("leaving Checkout without paying changes nothing, and a second try works", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Billing", "owner", "free");
    const owner = await signIn(browser, invite, "Bo");
    await toBilling(owner.page);
    await owner.page.getByRole("button", { name: "Upgrade to Team, $99 a month" }).click();
    await owner.page.getByRole("link", { name: "Back" }).click();
    await owner.page.waitForURL(/\/plan$/);
    await expect(plan(owner.page)).toContainText("is on Free");
    expect(await planRow(workspaceId)).toMatchObject({ plan: "free" });
    await owner.page.getByRole("button", { name: "Upgrade to Team, $99 a month" }).click();
    await owner.page.getByRole("link", { name: "Pay" }).click();
    await expect(plan(owner.page)).toContainText("is on Team", { timeout: 20_000 });
  });
});
