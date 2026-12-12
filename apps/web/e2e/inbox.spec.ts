import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newContext, newWorkspace, saved, signIn, signInWithCode, type } from "./helpers.ts";
import { inviteFrom, ownerAndGuest, query, shareWithGus, sidebar, titledPage } from "./sharing.ts";

/**
 * Mentions and the inbox (M5 PR 2; docs/design/m5-comments.md, "Notifications"): someone mentioned in a page or a
 * comment sees it in their inbox live and opens it at its block or thread; what is read on one device is read on
 * another; nobody hears of a page they can't see, and losing a page empties the inbox of it.
 */

const inboxLink = (page: Page) => sidebar(page).getByRole("link", { name: /^Inbox/ });
const inbox = (page: Page) => page.getByRole("region", { name: "Inbox" });
const panel = (page: Page) => page.getByRole("complementary", { name: "Comments" });
const notified = (pageId: string) =>
  query<{ email: string; kind: string }>(`SELECT u.email, n.kind FROM app.notification n JOIN auth."user" u ON u.id = n.user_id WHERE n.page_id = $1 ORDER BY n.created_at, u.email`, [pageId]);

/** Types `before`, then mentions someone by picking them from the "@" list, with the keyboard: at the window's end the list opens below it. */
async function mention(page: Page, before: string, name: string) {
  await type(page, `${before} @${name}`);
  await page.getByRole("listbox", { name: "Mention" }).getByRole("option", { name, selected: true }).waitFor();
  await page.keyboard.press("Enter");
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
    await sidebar(olu.page).getByRole("link", { name: "Plan" }).click();
    await editor(olu.page).click();
    // Enough above it that the block is off the screen when the page opens.
    for (let i = 0; i < 40; i++) {
      await type(olu.page, `Line ${i}`);
      await olu.page.keyboard.press("Enter");
    }
    await mention(olu.page, "Over to you", "Mel");
    await type(olu.page, "please");
    await saved(olu.page);

    await expect(inboxLink(mel.page)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await expect(inboxLink(melToo)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await inboxLink(mel.page).click();
    const item = inbox(mel.page).getByRole("listitem");
    await expect(item).toContainText("Olu mentioned you in the page");
    await expect(item).toContainText("Over to you @Mel please");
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
    await panel(owner.page).getByRole("button", { name: "Comment", exact: true }).click();
    const box = panel(owner.page).getByLabel("New comment on “Budget is final”");
    await box.pressSequentially("Is it, @Gu");
    await panel(owner.page).getByRole("option", { name: "Gus" }).click();
    await expect(box).toHaveValue("Is it, @Gus ");
    await panel(owner.page).getByRole("button", { name: "Comment", exact: true }).last().click();

    await expect(inboxLink(gus.page)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await inboxLink(gus.page).click();
    await inbox(gus.page).getByText("Is it, @Gus").click();
    const thread = panel(gus.page).getByRole("listitem", { name: "Thread on “Budget is final”" });
    await expect(thread).toHaveClass(/active/, { timeout: 30_000 });
    await thread.getByLabel("Reply").fill("Yes.");
    await thread.getByRole("button", { name: "Reply" }).click();

    await expect(inboxLink(owner.page)).toHaveText("Inbox1 unread", { timeout: 30_000 });
    await inboxLink(owner.page).click();
    await expect(inbox(owner.page).getByRole("listitem")).toContainText("Gus replied in a thread you're in");
    expect(await notified(planId)).toEqual([
      { email: gus.email, kind: "comment_mention" },
      { email: owner.email, kind: "reply" },
    ]);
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
    await inboxLink(gus.page).click();
    await expect(inbox(gus.page).getByRole("listitem")).toContainText("Look here @Gus", { timeout: 30_000 });

    await owner.page.getByRole("button", { name: "Share" }).click();
    await owner.page.getByRole("dialog", { name: "Share “Plan”" }).getByRole("button", { name: "Stop sharing with Gus" }).click();
    await expect(inbox(gus.page).getByRole("listitem")).toHaveCount(0, { timeout: 30_000 });
    await expect(inboxLink(gus.page)).toHaveText("Inbox");
    expect(await notified(planId)).toEqual([]);
  });
});
