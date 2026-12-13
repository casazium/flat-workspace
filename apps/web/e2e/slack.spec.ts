import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newWorkspace, notificationMail, saved, signIn, type, openSidebar } from "./helpers.ts";
import { inviteFrom, query, sidebar, titledPage, visit } from "./sharing.ts";
import { SLACK_STAND_IN, type SentToSlack } from "./slack-stand-in.ts";

/**
 * Slack (M5 PR 5; docs/design/m5-comments.md, "Slack"; decision 0069), against a stand-in for Slack: an owner connects
 * the workspace and comes back to it, what goes unread is sent to its person once, they can turn it off, and the app
 * says when Slack stops taking messages.
 */
const slack = (page: Page) => page.getByRole("region", { name: "Slack" });
const choice = (page: Page) => page.getByRole("checkbox", { name: /Message me in Slack/ });
const sentTo = async (email: string) => (await (await fetch(`${SLACK_STAND_IN}/sent?to=${encodeURIComponent(email)}`)).json()) as SentToSlack[];
/** Tells `email` of a mention eleven minutes ago, in the page's first block. */
const toldLongAgo = (pageId: string, email: string, from: string, excerpt: string) =>
  query(
    `INSERT INTO app.notification (user_id, workspace_id, page_id, kind, block_id, actor_id, excerpt, told_at)
     SELECT u.id, p.workspace_id, p.id, 'mention', NULL, a.id, $4, now() - interval '11 minutes' FROM app.page p, auth."user" u, auth."user" a WHERE p.id = $1 AND u.email = $2 AND a.email = $3 RETURNING id`,
    [pageId, email, from, excerpt],
  );
/** Connected eleven minutes before it was: messages are only sent about what came after. */
const connectedLongAgo = (workspaceId: string) => query("UPDATE app.slack_install SET connected_at = connected_at - interval '1 hour' WHERE workspace_id = $1 RETURNING workspace_id", [workspaceId]);

async function ownerAndMel(browser: Parameters<typeof signIn>[0]) {
  const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
  const owner = await signIn(browser, invite, "Olu");
  const planId = await titledPage(owner.page, "Plan");
  const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
  return { workspaceId, owner, mel, planId };
}
async function connect(page: Page): Promise<string> {
  await (await openSidebar(page)).getByRole("link", { name: "Members" }).click();
  await slack(page).getByRole("button", { name: "Connect Slack" }).click();
  const team = /Team \d+/.exec((await page.getByRole("heading", { name: /^Let this app into/ }).textContent())!)![0];
  await page.getByRole("link", { name: "Allow" }).click();
  await expect(slack(page)).toContainText(`Connected to ${team}`, { timeout: 30_000 });
  return team;
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("an owner connects Slack; a mention left unread reaches its person there once, its link opens the page, and they can turn it off", async ({ browser }) => {
    const { workspaceId, owner, mel, planId } = await ownerAndMel(browser);
    await (await openSidebar(mel.page)).getByRole("link", { name: /^Inbox/ }).click();
    await expect(mel.page.getByRole("checkbox", { name: /Email me/ })).toBeVisible();
    await expect(choice(mel.page)).toHaveCount(0);
    const team = await connect(owner.page);
    await expect(slack(owner.page)).toContainText("by Olu");
    await expect(slack(owner.page).getByRole("status")).toHaveText("Slack is connected.");
    // Mel's device hears of it, and offers the choice.
    await expect(choice(mel.page)).toBeChecked({ timeout: 30_000 });
    await connectedLongAgo(workspaceId);

    // A real mention, from the page to Slack.
    await visit(owner.page, `/p/${planId}`);
    await editor(owner.page).click();
    await type(owner.page, "Over to you @Mel");
    await owner.page.getByRole("listbox", { name: "Mention" }).getByRole("option", { name: "Mel", selected: true }).click();
    await type(owner.page, "please");
    await saved(owner.page);
    await expect(sidebar(mel.page).getByRole("link", { name: /^Inbox/ })).toHaveText("Inbox1 unread", { timeout: 30_000 });
    expect(await sentTo(mel.email)).toEqual([]);
    await query("UPDATE app.notification SET told_at = told_at - interval '11 minutes' WHERE page_id = $1 RETURNING id", [planId]);
    await expect.poll(async () => (await sentTo(mel.email)).length, { timeout: 30_000 }).toBe(1);
    const [message] = await sentTo(mel.email);
    expect(message).toMatchObject({ team, text: "Olu mentioned you on Plan" });
    expect(JSON.stringify(message!.blocks)).toContain("Over to you @Mel please");
    const link = new URL(/http[^"]*\/p\/[^"]*/.exec(JSON.stringify(message!.blocks))![0]);
    await mel.page.goto(`${link.pathname}${link.search}${link.hash}`);
    await expect(mel.page.getByLabel("Page title")).toHaveValue("Plan");
    await expect(sidebar(mel.page).getByRole("link", { name: /^Inbox/ })).toHaveText("Inbox", { timeout: 30_000 });

    // Off for Mel: the next one is emailed and not sent to Slack.
    await (await openSidebar(mel.page)).getByRole("link", { name: /^Inbox/ }).click();
    await choice(mel.page).click();
    await expect(choice(mel.page)).not.toBeChecked();
    await expect.poll(() => query("SELECT 1 FROM app.notification_setting WHERE workspace_id = $1 AND NOT slack AND email", [workspaceId]), { timeout: 30_000 }).toHaveLength(1);
    const before = notificationMail(mel.email).length;
    await query("UPDATE app.notification_email SET sent_until = now() - interval '12 minutes' WHERE workspace_id = $1 RETURNING user_id", [workspaceId]);
    await toldLongAgo(planId, mel.email, owner.email, "And this");
    await expect.poll(() => notificationMail(mel.email).length, { timeout: 30_000 }).toBe(before + 1);
    expect(await sentTo(mel.email)).toHaveLength(1);
  });
});

test.describe("negative", () => {
  test("turning it down in Slack connects nothing, and a member isn't offered it", async ({ browser }) => {
    const { workspaceId, owner, mel } = await ownerAndMel(browser);
    await (await openSidebar(owner.page)).getByRole("link", { name: "Members" }).click();
    await slack(owner.page).getByRole("button", { name: "Connect Slack" }).click();
    await owner.page.getByRole("link", { name: "Cancel" }).click();
    await expect(slack(owner.page).getByRole("status")).toContainText("turned down", { timeout: 30_000 });
    expect(await query("SELECT 1 FROM app.slack_install WHERE workspace_id = $1", [workspaceId])).toEqual([]);
    await visit(mel.page, "/members");
    await expect(mel.page.getByText("Only the workspace's owners and admins manage its members.")).toBeVisible();
    await expect(slack(mel.page)).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("removed from Slack, it says so and can be connected again; disconnected, the choice goes from everyone's inbox", async ({ browser }) => {
    const { workspaceId, owner, mel, planId } = await ownerAndMel(browser);
    await (await openSidebar(mel.page)).getByRole("link", { name: /^Inbox/ }).click();
    const team = await connect(owner.page);
    await expect(choice(mel.page)).toBeVisible({ timeout: 30_000 });
    await connectedLongAgo(workspaceId);
    await fetch(`${SLACK_STAND_IN}/remove?team=${encodeURIComponent(team)}`, { method: "POST" });
    await toldLongAgo(planId, mel.email, owner.email, "Lost");
    await expect(choice(mel.page)).toHaveCount(0, { timeout: 30_000 });

    await visit(owner.page, "/inbox");
    await visit(owner.page, "/members");
    await expect(slack(owner.page).getByRole("alert")).toContainText(`${team} no longer lets this app send messages`, { timeout: 30_000 });
    await slack(owner.page).getByRole("button", { name: "Connect again" }).click();
    await owner.page.getByRole("link", { name: "Allow" }).click();
    await expect(slack(owner.page)).toContainText("Connected to Team", { timeout: 30_000 });
    await expect(choice(mel.page)).toBeVisible({ timeout: 30_000 });

    await slack(owner.page).getByRole("button", { name: "Disconnect" }).click();
    await owner.page.getByRole("alertdialog", { name: "Disconnect Slack" }).getByRole("button", { name: "Disconnect" }).click();
    await expect(slack(owner.page).getByRole("button", { name: "Connect Slack" })).toBeVisible();
    await expect(choice(mel.page)).toHaveCount(0, { timeout: 30_000 });
    expect(await sentTo(mel.email)).toEqual([]);
  });
});
