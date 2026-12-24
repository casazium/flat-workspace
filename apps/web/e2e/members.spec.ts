import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, join, networkSwitch, newContext, newEmail, newWorkspace, openScreen, openSettings, signIn, signInWithCode } from "./helpers.ts";
import { E2E_DATABASE_URL } from "./stack.ts";

/**
 * The members screen (M2 PR 11a): an owner invites someone with a link made there, changes their role and removes
 * them; each change is written on the device, reaches apps/server through the upload queue, and reaches the other
 * person's app through PowerSync. What the server refuses is listed under "Couldn't save".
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
const roleOf = async (workspaceId: string, email: string) =>
  (
    await query<{ role: string; removed: boolean }>(
      `SELECT m.role, m.removed_at IS NOT NULL AS removed FROM app.workspace_member m JOIN auth."user" u ON u.id = m.user_id WHERE m.workspace_id = $1 AND u.email = $2`,
      [workspaceId, email],
    )
  )[0];

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Pages" });
const membersList = (page: Page) => page.getByRole("list", { name: "Members" });

/** The owner opens the members screen and makes an invite link for `role`; returns its path. */
async function inviteFrom(owner: Page, role: string): Promise<string> {
  await openScreen(owner, "Members");
  await owner.getByLabel("Invite as").selectOption(role);
  await owner.getByRole("button", { name: "Make an invite link" }).click();
  const link = new URL(await owner.getByLabel("Invite link").inputValue());
  return link.pathname + link.hash;
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("an owner invites someone with a link from the members screen, then makes them an admin, which their app follows", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const link = await inviteFrom(owner.page, "member");
    const grace = await signIn(browser, link, "Grace");
    const settings = await openSettings(grace.page);
    await expect(settings.getByRole("link", { name: "Import" })).toBeVisible();
    await expect(settings.getByRole("link", { name: "Members" })).toHaveCount(0);
    await expect(membersList(owner.page)).toContainText("Grace", { timeout: 30_000 });
    await owner.page.getByLabel("Role of Grace").selectOption("admin");
    await expect.poll(() => roleOf(workspaceId, grace.email), { timeout: 30_000 }).toEqual({ role: "admin", removed: false });
    // Grace's app follows her new role as her membership row arrives.
    await expect(settings.getByRole("link", { name: "Members" })).toBeVisible({ timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("a member has no members screen, and the invite link works only once", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const link = await inviteFrom(owner.page, "member");
    const grace = await signIn(browser, link, "Grace");
    await expect((await openSettings(grace.page)).getByRole("link", { name: "Members" })).toHaveCount(0);
    await grace.page.evaluate(() => {
      history.pushState(null, "", "/members");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    await expect(grace.page.getByText("Only the workspace's owners and admins manage its members.")).toBeVisible();
    // A second person can't join with the same link.
    const other = await (await newContext(browser)).newPage();
    await other.goto(link);
    await expect(other.getByText("This invite link has expired or was already used. Ask for a new one.")).toBeVisible();
  });

  test("a removal the server refuses, made offline, is listed under \"Couldn't save\" with the reason", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const link = await inviteFrom(owner.page, "guest");
    const gus = await signIn(browser, link, "Gus");
    await expect(membersList(owner.page)).toContainText("Gus", { timeout: 30_000 });
    const network = await networkSwitch(owner.context);
    await network.off();
    await owner.page.getByRole("button", { name: "Remove Gus" }).click();
    await owner.page.getByRole("alertdialog", { name: "Remove Gus" }).getByRole("button", { name: "Remove" }).click();
    await expect(membersList(owner.page)).not.toContainText("Gus");
    // Meanwhile Gus leaves on the server, so there is no one left to remove.
    await query(`UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = (SELECT id FROM auth."user" WHERE email = $2)`, [workspaceId, gus.email]);
    await network.on();
    const list = owner.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("from the workspace", { timeout: 30_000 });
    await expect(list).toContainText("They aren't in the workspace any more.");
  });
});

test.describe("edge cases", () => {
  test("on Free, the third member joins, the fourth is told the plan is full, and the owner sees why on the plan screen (M7 PR 1)", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner", "free");
    const owner = await signIn(browser, invite, "Olu");
    const link = await inviteFrom(owner.page, "member");
    await expect(owner.page.getByText("Free: 2 member seats left. Guests take no seat.")).toBeVisible({ timeout: 30_000 });
    await signIn(browser, link, "Grace");
    await signIn(browser, await inviteFrom(owner.page, "member"), "Hal");
    await expect(membersList(owner.page)).toContainText("Hal", { timeout: 30_000 });
    await expect(owner.page.getByText(/^Free has no member seats left/)).toBeVisible({ timeout: 30_000 });
    // A link still works for a guest, and refuses a fourth member with the reason.
    const ivy = await (await newContext(browser)).newPage();
    await ivy.goto(await inviteFrom(owner.page, "member"));
    await signInWithCode(ivy, newEmail("Ivy"));
    await ivy.getByLabel("Your name").fill("Ivy");
    await join(ivy);
    await expect(ivy.getByRole("alert")).toContainText("this workspace is on Free, which allows 3 members, and it has 3");
    await signIn(browser, await inviteFrom(owner.page, "guest"), "Gus");
    await expect(membersList(owner.page)).toContainText("Gus", { timeout: 30_000 });
    await expect(membersList(owner.page)).not.toContainText("Ivy");
    await openScreen(owner.page, "Billing");
    await expect(owner.page.getByText("E2E Studio is on Free.")).toBeVisible();
    await expect(owner.page.getByRole("definition").first()).toHaveText("3 of 3 (no seats left)");
  });

  test("a guest made a member offline into a full Free workspace is listed under \"Couldn't save\" with the plan's reason (M7 PR 7)", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner", "free");
    const owner = await signIn(browser, invite, "Olu");
    await signIn(browser, await inviteFrom(owner.page, "guest"), "Gus");
    await signIn(browser, await inviteFrom(owner.page, "member"), "Grace");
    await signIn(browser, await inviteFrom(owner.page, "member"), "Hal");
    await expect(membersList(owner.page)).toContainText("Hal", { timeout: 30_000 });
    await expect(membersList(owner.page)).toContainText("Gus", { timeout: 30_000 });
    const network = await networkSwitch(owner.context);
    await network.off();
    await owner.page.getByLabel("Role of Gus").selectOption("member");
    await network.on();
    const list = owner.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("Making Gus a member", { timeout: 30_000 });
    await expect(list).toContainText("This workspace is on Free, which allows 3 members, and it has 3");
  });

  test("removing someone takes the workspace away from their open app", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const link = await inviteFrom(owner.page, "member");
    const grace = await signIn(browser, link, "Grace");
    await expect(membersList(owner.page)).toContainText("Grace", { timeout: 30_000 });
    await owner.page.getByRole("button", { name: "Remove Grace" }).click();
    await owner.page.getByRole("alertdialog", { name: "Remove Grace" }).getByRole("button", { name: "Remove" }).click();
    await expect(grace.page.getByRole("heading", { name: "No longer in E2E Studio" })).toBeVisible({ timeout: 30_000 });
    expect(await roleOf(workspaceId, grace.email)).toEqual({ role: "member", removed: true });
  });

  test("the invite button waits for the seats left, so a press as they arrive isn't lost", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't route the app's requests (as in templates.spec.ts); the workspace's tests cover the wait");
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner", "free").invite, "Olu");
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/plan", async (route) => {
      await held;
      await route.continue();
    });
    await openScreen(page, "Members");
    await expect(membersList(page)).toContainText("Olu");
    const make = page.getByRole("button", { name: "Make an invite link" });
    // It was here before the seats, and moved from under a press as they arrived: the press did nothing.
    await expect(make).toHaveCount(0);
    release();
    await expect(make).toBeVisible();
    await expect(page.getByText("Free: 2 member seats left. Guests take no seat.")).toBeVisible();
    const box = (await make.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.getByLabel("Invite link")).toBeVisible();
  });
});
