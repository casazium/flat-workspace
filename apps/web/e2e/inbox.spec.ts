import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newContext, newWorkspace, notificationMail, openComments, saved, signIn, signInWithCode, type, openSidebar } from "./helpers.ts";
import { inviteFrom, ownerAndGuest, query, shareWithGus, sidebar, titledPage } from "./sharing.ts";

/**
 * Mentions and the inbox (M5 PR 2; docs/design/m5-comments.md, "Notifications"): someone mentioned in a page or a
 * comment sees it in their inbox live and opens it at its block or thread; what is read on one device is read on
 * another; nobody hears of a page they can't see, and losing a page empties the inbox of it.
 */

const inboxLink = (page: Page) => sidebar(page).getByRole("link", { name: /^Inbox/ });
/** Opens the inbox from the page list, the phone's drawer opened for it first. */
const openInbox = async (page: Page) => (await openSidebar(page)).getByRole("link", { name: /^Inbox/ }).click();
const inbox = (page: Page) => page.getByRole("region", { name: "Inbox" });
// Hidden too: on a phone the panel is in a closed sheet, and its text is still checked there.
const panel = (page: Page) => page.getByRole("complementary", { name: "Comments", includeHidden: true });
const notified = (pageId: string) =>
  query<{ email: string; kind: string }>(`SELECT u.email, n.kind FROM app.notification n JOIN auth."user" u ON u.id = n.user_id WHERE n.page_id = $1 ORDER BY n.created_at, u.email`, [pageId]);

/** Types `before`, then mentions someone by picking them from the "@" list, with the mouse: at the window's end the list opens above the line (M5 PR 3). */
async function mention(page: Page, before: string, name: string) {
  await type(page, `${before} @${name}`);
  await page.getByRole("listbox", { name: "Mention" }).getByRole("option", { name, selected: true }).click();
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a mention in a page reaches its person's inbox, opens at its block, and reads as read on their other device", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const olu = await signIn(browser, invite, "Olu");
    const planId = await titledPage(olu.page, "Plan");
    const mel = await signIn(browser, await inviteFrom(olu.page, "member"), "Mel");
    const melToo = await (await newContext(browser)).newPage();
    await melToo.goto("/");
    await signInWithCode(melToo, mel.email);
    await expect(inboxLink(melToo)).toHaveText("Inbox", { timeout: 30_000 });

    // Mel can be mentioned once their membership has reached this device.
    await expect(olu.page.getByRole("list", { name: "Members" })).toContainText("Mel", { timeout: 30_000 });
    await (await openSidebar(olu.page)).getByRole("link", { name: "Plan" }).click();
    await editor(olu.page).click();
    // Enough above it that the block is off the screen when the page opens.
    for (let i = 0; i < 40; i++) {
      await type(olu.page, `Line ${i}`);
      await olu.page.keyboard.press("Enter");
    }
    // The mention last: the excerpt is the line as it stood when the server looked, which it may do as soon as it's there.
    await mention(olu.page, "Over to you please", "Mel");
    await saved(olu.page);

    await expect(inboxLink(mel.page)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await expect(inboxLink(melToo)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await openInbox(mel.page);
    const item = inbox(mel.page).getByRole("listitem");
    await expect(item).toContainText("Olu mentioned you in the page");
    await expect(item).toContainText("Over to you please @Mel");
    await item.getByText("Over to you").click();
    await expect(mel.page.getByLabel("Page title")).toHaveValue("Plan");
    await expect(editor(mel.page).locator("p", { hasText: "Over to you" })).toBeInViewport({ timeout: 30_000 });
    await expect(inboxLink(mel.page)).toHaveText("Inbox");
    await expect(inboxLink(melToo)).toHaveText("Inbox", { timeout: 30_000 });
    expect(await notified(planId)).toEqual([{ email: mel.email, kind: "mention" }]);
  });

  test("a comment's mention and a reply reach the inbox and open their thread", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await type(owner.page, "Budget is final");
    await saved(owner.page);
    const dialog = await shareWithGus(owner.page, "comment");
    await dialog.getByRole("button", { name: "Done" }).click();

    await editor(owner.page).locator("p", { hasText: "Budget is final" }).selectText();
    await (await openComments(owner.page)).getByRole("button", { name: "Comment", exact: true }).click();
    const box = panel(owner.page).getByLabel("New comment on “Budget is final”");
    await box.pressSequentially("Is it, @Gu");
    await panel(owner.page).getByRole("option", { name: "Gus" }).click();
    await expect(box).toHaveValue("Is it, @Gus ");
    await panel(owner.page).getByRole("button", { name: "Comment", exact: true }).last().click();

    await expect(inboxLink(gus.page)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await openInbox(gus.page);
    await inbox(gus.page).getByText("Is it, @Gus").click();
    const thread = panel(gus.page).getByRole("listitem", { name: "Thread on “Budget is final”" });
    await expect(thread).toHaveClass(/active/, { timeout: 30_000 });
    await thread.getByRole("button", { name: "Reply" }).click();
    await thread.getByLabel("Reply").fill("Yes.");
    await thread.getByRole("button", { name: "Send" }).click();

    await expect(inboxLink(owner.page)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await openInbox(owner.page);
    await expect(inbox(owner.page).getByRole("listitem")).toContainText("Gus replied in a thread you're in");
    expect(await notified(planId)).toEqual([
      { email: gus.email, kind: "comment_mention" },
      { email: owner.email, kind: "reply" },
    ]);
  });
});

/** Makes everything told about a page eleven minutes older, as if its people hadn't looked; the server mails within seconds. */
const elevenMinutesPass = (pageId: string) => query("UPDATE app.notification SET told_at = told_at - interval '11 minutes' WHERE page_id = $1 RETURNING id", [pageId]);

test.describe("positive, email (M5 PR 3)", () => {
  test("what goes unread is emailed once; its link opens the thread and reads it; unsubscribing stops the next", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await type(owner.page, "Budget is final");
    await saved(owner.page);
    await (await shareWithGus(owner.page, "comment")).getByRole("button", { name: "Done" }).click();
    await editor(owner.page).locator("p", { hasText: "Budget is final" }).selectText();
    await (await openComments(owner.page)).getByRole("button", { name: "Comment", exact: true }).click();
    const box = panel(owner.page).getByLabel("New comment on “Budget is final”");
    await box.pressSequentially("Is it, @Gu");
    await panel(owner.page).getByRole("option", { name: "Gus" }).click();
    await panel(owner.page).getByRole("button", { name: "Comment", exact: true }).last().click();
    await expect(inboxLink(gus.page)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    expect(notificationMail(gus.email)).toEqual([]);

    expect(await elevenMinutesPass(planId)).toHaveLength(1);
    await expect.poll(() => notificationMail(gus.email).length, { timeout: 30_000 }).toBe(1);
    const [mail] = notificationMail(gus.email);
    expect(mail!.subject).toContain("mentioned you in a comment on Plan");
    expect(mail!.text).toContain("Is it, @Gus");
    const link = /https?:\/\/\S+#thread=\S+/.exec(mail!.text)![0];
    const [path, stop] = [new URL(link), new URL(/<(.+)>/.exec(mail!.headers["List-Unsubscribe"]!)![1]!)];

    await gus.page.goto(`${path.pathname}${path.search}${path.hash}`);
    await expect(panel(gus.page).getByRole("listitem", { name: "Thread on “Budget is final”" })).toHaveClass(/active/, { timeout: 30_000 });
    await expect(inboxLink(gus.page)).toHaveText("Inbox", { timeout: 30_000 });

    // Opened in a browser with no one signed in, as a mail app's would be.
    await openInbox(gus.page);
    const setting = inbox(gus.page).getByRole("checkbox", { name: /Email me/ });
    await expect(setting).toBeChecked();
    const elsewhere = await (await newContext(browser)).newPage();
    await elsewhere.goto(`${stop.pathname}${stop.search}`);
    await expect(elsewhere.getByText(/E2E/)).toBeVisible();
    await expect(setting).toBeChecked();
    await elsewhere.getByRole("button", { name: "Stop emails" }).click();
    await expect(elsewhere.getByText("Emails stopped")).toBeVisible();
    await expect(setting).not.toBeChecked({ timeout: 30_000 });

    // Told again, with email off: the owner, who is told too, is emailed and Gus isn't.
    await query("UPDATE app.notification SET read_at = NULL, told_at = now() - interval '11 minutes' WHERE page_id = $1 RETURNING id", [planId]);
    const thread = await query<{ id: string }>("SELECT id FROM app.comment_thread WHERE page_id = $1", [planId]);
    await query("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, block_id, actor_id, excerpt, told_at) SELECT u.id, t.workspace_id, t.page_id, 'mention', t.block_id, u.id, 'marker', now() - interval '11 minutes' FROM app.comment_thread t, auth.\"user\" u WHERE t.id = $1 AND u.email = $2 RETURNING id", [thread[0]!.id, owner.email]);
    await expect.poll(() => notificationMail(owner.email).length, { timeout: 30_000 }).toBe(1);
    expect(notificationMail(gus.email)).toHaveLength(1);
  });
});

test.describe("negative", () => {
  test("a guest mentioned on a page they can't see isn't told; the author is, and can share it", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await mention(owner.page, "Secret plan for", "Gus");
    await saved(owner.page);
    const warning = owner.page.getByRole("status", { name: "People who aren't told" });
    await expect(warning).toContainText("Gus can't see this page");
    // The page service has looked, and recorded the mention.
    await expect.poll(() => query("SELECT 1 FROM app.page_mention WHERE page_id = $1", [planId]), { timeout: 30_000 }).toHaveLength(1);
    expect(await notified(planId)).toEqual([]);
    await expect(inboxLink(gus.page)).toHaveText("Inbox");

    await warning.getByRole("button", { name: "Share" }).click();
    const dialog = await shareWithGus(owner.page, "view");
    await dialog.getByRole("button", { name: "Done" }).click();
    await expect(warning).toHaveCount(0, { timeout: 30_000 });
  });
});

test.describe("edge cases", () => {
  test("stopping sharing a page takes its notifications from the guest's inbox", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    const dialog = await shareWithGus(owner.page, "view");
    await dialog.getByRole("button", { name: "Done" }).click();
    await editor(owner.page).click();
    await mention(owner.page, "Look here", "Gus");
    await saved(owner.page);
    await openInbox(gus.page);
    await expect(inbox(gus.page).getByRole("listitem")).toContainText("Look here @Gus", { timeout: 30_000 });

    await owner.page.getByRole("button", { name: "Share" }).click();
    await owner.page.getByRole("dialog", { name: "Share “Plan”" }).getByRole("button", { name: "Stop sharing with Gus" }).click();
    await expect(inbox(gus.page).getByRole("listitem")).toHaveCount(0, { timeout: 30_000 });
    await expect(inboxLink(gus.page)).toHaveText("Inbox");
    expect(await notified(planId)).toEqual([]);
  });

  test("a mention's text in the inbox keeps up with the sentence as it's finished, and moves with it to a new line", async ({ browser }) => {
    const { owner, gus, planId } = await ownerAndGuest(browser);
    const dialog = await shareWithGus(owner.page, "view");
    await dialog.getByRole("button", { name: "Done" }).click();
    await editor(owner.page).click();
    await mention(owner.page, "Over to you", "Gus");
    await openInbox(gus.page);
    const item = inbox(gus.page).getByRole("listitem");
    await expect(item).toContainText("Over to you @Gus", { timeout: 30_000 });
    // Told already, with the sentence half written.
    await type(owner.page, "please");
    await expect(item).toContainText("Over to you @Gus please", { timeout: 30_000 });
    // To the start of the line, the page's only one: WebKit on a Mac doesn't go there with Home.
    for (let i = 0; i < 30; i++) await owner.page.keyboard.press("ArrowLeft");
    await owner.page.keyboard.press("Enter");
    await type(owner.page, "Well then: ");
    await expect(item).toContainText("Well then: Over to you @Gus please", { timeout: 30_000 });
    await expect(inboxLink(gus.page)).toHaveText("Inbox1 unread");
    expect(await notified(planId)).toHaveLength(1);
    await item.getByText("Well then").click();
    await expect(editor(gus.page).locator("p", { hasText: "Well then" })).toBeInViewport({ timeout: 30_000 });
    await expect(inboxLink(gus.page)).toHaveText("Inbox");
  });
});
