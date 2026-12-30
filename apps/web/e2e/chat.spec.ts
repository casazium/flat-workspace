import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newWorkspace, openScreen, openSidebar, phone, saved, signIn, startNew, type } from "./helpers.ts";
import { inviteFrom, query, titledPage } from "./sharing.ts";

/**
 * Chat (M6 PR 2c; docs/design/m6-ai-mcp.md, "Chat"), against the stand-in provider (AI_STANDIN=on in stack.ts). The
 * person's message decides what the stand-in does: [[read]] reads the open page, [[append]] and [[replace]] propose a
 * change to it, [[rename]] a new title, [[misnamed]] one cut short and then the whole one, [[written]] and [[stubborn]] write a call as text, [[busy]] is rate limited. Proposals change nothing until Apply, which writes as the person, and syncs.
 */
/** The panel: beside the page, or on a phone a sheet over it (a dialog). */
const chat = (page: Page) => page.getByRole(phone() ? "dialog" : "complementary", { name: "Chat" });
const usage = (workspaceId: string) => query<{ state: string; feature: string }>("SELECT state, feature FROM app.ai_usage WHERE workspace_id = $1 ORDER BY id", [workspaceId]);

async function planWith(owner: Page, line: string): Promise<string> {
  const planId = await titledPage(owner, "Plan");
  await editor(owner).click();
  await type(owner, line);
  await saved(owner);
  return planId;
}
async function openPlan(page: Page, line: string) {
  await (await openSidebar(page)).getByRole("link", { name: "Plan" }).click({ timeout: 30_000 });
  await expect(editor(page)).toContainText(line, { timeout: 30_000 });
}
/** Opens chat from the page list, unless it's open (on a phone the page list is behind it then). */
async function openChat(page: Page) {
  if ((await chat(page).count()) === 0) await (await openSidebar(page)).getByRole("button", { name: "Chat" }).click({ timeout: 30_000 });
  await expect(chat(page)).toBeVisible();
}
async function say(page: Page, words: string) {
  await openChat(page);
  await chat(page).getByLabel("Message").fill(words);
  await chat(page).getByRole("button", { name: "Send" }).click();
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("reads the open page as the person, and cites it", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "What does this page say? [[read]]");
    await expect(chat(owner.page).locator(".chat-text")).toHaveText("I read Plan.", { timeout: 30_000 });
    await expect(chat(owner.page).locator(".chat-cites").getByRole("link", { name: "Plan" })).toBeVisible();
    await expect(chat(owner.page)).toContainText("Answers by Claude, through E2E Studio's managed AI");
    await expect.poll(() => usage(workspaceId)).toEqual([
      { state: "settled", feature: "chat" },
      { state: "settled", feature: "chat" },
    ]);
  });

  test("a proposed change waits for Apply, then is the member's edit, seen by everyone", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openPlan(mel.page, "launch on monday");
    await openPlan(owner.page, "launch on monday");
    await say(mel.page, "Add a line [[append]]");
    const proposal = chat(mel.page).getByRole("region", { name: "Proposed: Add to “Plan”" });
    await expect(proposal).toContainText("Added by the stand-in.", { timeout: 30_000 });
    // Nothing changes before Apply.
    await expect(editor(owner.page)).not.toContainText("Added by the stand-in.");
    await proposal.getByRole("button", { name: "Apply" }).click();
    await expect(proposal).toContainText("Applied.");
    await expect(editor(owner.page)).toContainText("Added by the stand-in.", { timeout: 30_000 });
    await expect(editor(mel.page)).toContainText("Added by the stand-in.", { timeout: 30_000 });
  });

  test("a card holds still while Apply is pressed, though words go on coming over it", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "Add a line [[append]] [[slow]]");
    const apply = chat(owner.page).getByRole("region", { name: "Proposed: Add to “Plan”" }).getByRole("button", { name: "Apply" });
    const words = chat(owner.page).locator(".chat-text");
    await expect(words).toContainText("I proposed", { timeout: 30_000 });
    // Its top edge, which a line more over it would leave to the card's text. One that came before the press was down
    // has moved it already: let go off the button, and press it where it is now.
    let at = (await apply.boundingBox())!;
    for (;;) {
      await owner.page.mouse.move(at.x + at.width / 2, at.y + 3);
      await owner.page.mouse.down();
      const now = (await apply.boundingBox())!;
      if (now.y === at.y) break;
      await owner.page.mouse.move(at.x + at.width / 2, 3);
      await owner.page.mouse.up();
      at = now;
    }
    const said = (await words.textContent())!;
    const all = Array.from({ length: 6 }, () => "I proposed a change: apply it if it looks right.").join(" ");
    // Lines are still to come, or this would show nothing.
    expect(said.length).toBeLessThan(all.length - 60);
    await owner.page.waitForTimeout(2_500);
    const then = [await words.textContent(), await apply.boundingBox()];
    await owner.page.mouse.up();
    await expect(chat(owner.page)).toContainText("Applied.", { timeout: 30_000 });
    expect(then).toEqual([said, at]);
    // What came meanwhile is there again, and the answer goes on to its end.
    await expect(words).toContainText(all, { timeout: 60_000 });
    await expect(editor(owner.page)).toContainText("Added by the stand-in.", { timeout: 30_000 });
  });

  test("a new title is proposed, changes nothing before Apply, and then is the page's, though the model first wrote its call as text", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "Change the title [[written]]");
    const proposal = chat(owner.page).getByRole("region", { name: "Proposed: Rename “Plan” to “Named by the stand-in”" });
    await expect(proposal).toBeVisible({ timeout: 30_000 });
    await expect(chat(owner.page)).not.toContainText("rename_page");
    await expect(owner.page.getByLabel("Page title")).toHaveValue("Plan");
    await proposal.getByRole("button", { name: "Apply" }).click();
    await expect(proposal).toContainText("Applied.");
    await expect(owner.page.getByLabel("Page title")).toHaveValue("Named by the stand-in", { timeout: 30_000 });
  });
});

test.describe("negative", () => {
  test("a model that keeps writing its calls as text ends the answer, saying nothing was changed", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "Change the title [[stubborn]]");
    await expect(chat(owner.page).getByRole("alert")).toContainText("so nothing was changed", { timeout: 30_000 });
    await expect(chat(owner.page)).not.toContainText("rename_page");
    // An answer in words says so too.
    await say(owner.page, "go ahead");
    await expect(chat(owner.page)).toContainText("This answer didn't propose or make any changes.", { timeout: 30_000 });
    await expect(owner.page.getByLabel("Page title")).toHaveValue("Plan");
  });

  test("an answer that claims a change it didn't propose is put right, or said to be wrong", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "Change the title [[boasts]]");
    await expect(chat(owner.page)).toContainText("Nothing was added or changed, whatever this answer says.", { timeout: 30_000 });
    // Told that nothing was proposed, this one proposes it.
    await say(owner.page, "Change the title [[claims]]");
    await expect(chat(owner.page).getByRole("button", { name: "Apply" })).toBeVisible({ timeout: 30_000 });
    await expect(chat(owner.page)).not.toContainText("whatever this answer says");
    await expect(owner.page.getByLabel("Page title")).toHaveValue("Plan");
  });

  test("a member allows AI on their Private pages from chat, and takes it back in Settings", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await openScreen(owner.page, "AI");
    await owner.page.getByRole("radio", { name: /Another AI service/ }).check();
    await owner.page.getByLabel("The service's address").fill("https://llm.example.com/v1");
    await owner.page.getByRole("button", { name: "Check" }).click();
    await owner.page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(owner.page.getByText("Saved. Requests go there from now on.")).toBeVisible();
    const { page } = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await startNew(page, "New private page");
    await page.getByLabel("Page title").fill("Diary");
    await editor(page).click();
    await type(page, "dear diary");
    await saved(page);
    // The title goes apart from the text, and chat reads what the server has.
    await expect.poll(() => query("SELECT title FROM app.page WHERE workspace_id = $1 AND scope = 'private'", [workspaceId]), { timeout: 30_000 }).toEqual([{ title: "Diary" }]);
    const allow = chat(page).getByRole("button", { name: "Allow AI on my Private pages" });
    await openChat(page);
    await allow.click();
    await expect(allow).toHaveCount(0);
    await say(page, "What does this page say? [[read]]");
    await expect(chat(page).locator(".chat-text")).toHaveText("I read Diary.", { timeout: 30_000 });
    await chat(page).getByRole("button", { name: "New chat" }).click();
    await chat(page).getByRole("button", { name: "Close chat" }).click();

    await openScreen(page, "AI");
    const choice = page.getByRole("checkbox", { name: "Allow AI on my Private pages" });
    await expect(choice).toBeChecked();
    await choice.click();
    await expect.poll(() => query("SELECT private_allowed FROM app.ai_person_setting WHERE workspace_id = $1", [workspaceId])).toEqual([{ private_allowed: false }]);
    await expect(choice).not.toBeChecked();
    await (await openSidebar(page)).getByRole("link", { name: "Diary" }).click();
    await openChat(page);
    await expect(allow).toBeVisible();
    await say(page, "What does this page say? [[read]]");
    await expect(chat(page).locator(".chat-text")).toContainText("WHAT DOES THIS PAGE SAY?", { timeout: 30_000 });
    // And it's still so in a tab opened later, where Ask AI asks too, and allows it again.
    await page.reload();
    await openScreen(page, "AI");
    await expect(choice).not.toBeChecked();
    await (await openSidebar(page)).getByRole("link", { name: "Diary" }).click();
    await editor(page).locator("p", { hasText: "dear diary" }).selectText();
    await page.getByRole("toolbar", { name: "Selected text" }).getByRole("button", { name: "Ask AI" }).click();
    const inline = page.getByRole("region", { name: "Ask AI" });
    await inline.getByRole("button", { name: "Allow AI on my Private pages" }).click();
    await expect(inline.getByRole("button", { name: "Allow AI on my Private pages" })).toHaveCount(0);
    await expect.poll(() => query("SELECT private_allowed FROM app.ai_person_setting WHERE workspace_id = $1", [workspaceId])).toEqual([{ private_allowed: true }]);
  });

  test("an answer that comes back empty is finished, or said to be missing", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "What is our refund policy? [[blank]]");
    await expect(chat(owner.page)).toContainText("I found nothing about that.", { timeout: 30_000 });
    await expect(chat(owner.page).getByRole("alert")).toHaveCount(0);
    await say(owner.page, "What is our refund policy? [[mute]]");
    await expect(chat(owner.page).getByRole("alert")).toContainText("stopped without finishing its answer", { timeout: 30_000 });
  });

  test("with AI switched off, members have no Chat", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "nothing to ask");
    await openScreen(owner.page, "AI");
    await owner.page.getByRole("checkbox", { name: "AI for E2E Studio" }).click();
    await expect(owner.page.getByRole("checkbox", { name: "AI for E2E Studio" })).not.toBeChecked();
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    await openPlan(mel.page, "nothing to ask");
    await expect((await openSidebar(mel.page)).getByRole("button", { name: "Chat" })).toHaveCount(0);
    expect(await usage(workspaceId)).toEqual([]);
  });

  test("a rate-limited answer says so, and costs nothing", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "anything");
    await say(owner.page, "Hello [[busy]]");
    await expect(chat(owner.page).getByRole("alert")).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => usage(workspaceId)).toEqual([{ state: "settled", feature: "chat" }]);
    const [row] = await query<{ charged: number }>("SELECT charged_micros::int AS charged FROM app.ai_usage WHERE workspace_id = $1", [workspaceId]);
    expect(row!.charged).toBe(0);
  });
});

test.describe("edge cases", () => {
  test("a title the model cut short is corrected before Apply: the first card is replaced, and only the whole title is applied", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "Change the title [[misnamed]]");
    const cut = chat(owner.page).getByRole("region", { name: "Proposed: Rename “Plan” to “Named”" });
    const whole = chat(owner.page).getByRole("region", { name: "Proposed: Rename “Plan” to “Named by the stand-in”" });
    await expect(whole).toContainText("Nothing changes until you press Apply.", { timeout: 30_000 });
    await expect(cut).toContainText("Replaced by a newer one below.");
    await expect(cut.getByRole("button")).toHaveCount(0);
    await expect(whole.getByRole("button", { name: "Apply" })).toBeEnabled({ timeout: 30_000 });
    await expect(owner.page.getByLabel("Page title")).toHaveValue("Plan");
    await whole.getByRole("button", { name: "Apply" }).click();
    await expect(whole).toContainText("Applied.");
    await expect(whole).not.toContainText("Nothing changes until");
    await expect(owner.page.getByLabel("Page title")).toHaveValue("Named by the stand-in", { timeout: 30_000 });
  });

  test("a page changed after the proposal isn't written over: Apply says so and asks again", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "first words");
    await say(owner.page, "Rewrite the start [[replace]]");
    const proposal = chat(owner.page).getByRole("region", { name: "Proposed: Change “Plan”" });
    await expect(proposal).toContainText("Replaced by the stand-in.", { timeout: 30_000 });
    // The block changes before Apply. On a phone the page is behind the chat: it's closed to edit, and opened again
    // with the proposal still in it.
    if (phone()) await chat(owner.page).getByRole("button", { name: "Close chat" }).click();
    await editor(owner.page).locator("p", { hasText: "first words" }).click();
    await editor(owner.page).press("End");
    await type(owner.page, " and more");
    await saved(owner.page);
    await openChat(owner.page);
    await proposal.getByRole("button", { name: "Apply" }).click();
    await expect(proposal).toContainText("The page changed since this was proposed", { timeout: 30_000 });
    // The person's words stay (where they went in the line doesn't matter: WebKit on a phone has no End key).
    await expect(editor(owner.page)).toContainText("and more");
    await expect(editor(owner.page)).toContainText("first words");
    await expect(editor(owner.page)).not.toContainText("Replaced by the stand-in.");
  });
});

test.describe("positive: text made a new page instead", () => {
  test("text offered for the open page becomes a page of its own, and the open page stays as it was", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "Add a page [[append]]");
    await expect(chat(owner.page).getByRole("region", { name: "Proposed: Add to “Plan”" })).toBeVisible({ timeout: 30_000 });
    await chat(owner.page).getByRole("button", { name: "Make it a new page instead" }).click();
    const proposal = chat(owner.page).getByRole("region", { name: "Proposed: New page “Untitled” at the top of the workspace" });
    await proposal.getByRole("button", { name: "Apply" }).click();
    await expect(proposal).toContainText("Applied.", { timeout: 30_000 });
    await expect(editor(owner.page)).not.toContainText("Added by the stand-in.");
    await proposal.getByRole("link", { name: "Open it" }).click();
    await expect(editor(owner.page)).toContainText("Added by the stand-in.", { timeout: 30_000 });
    expect(await query("SELECT title, parent_id, scope FROM app.page WHERE workspace_id = $1 ORDER BY title", [workspaceId])).toEqual([
      { title: "", parent_id: null, scope: "workspace" },
      { title: "Plan", parent_id: null, scope: "workspace" },
    ]);
  });
});

test.describe("negative: a change for a page that isn't open", () => {
  test("the card says so before Apply, and not for the open page", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const planId = await planWith(owner.page, "launch on monday");
    await say(owner.page, "Rename this page [[rename]]");
    await expect(chat(owner.page).getByRole("region", { name: "Proposed: Rename “Plan” to “Named by the stand-in”" })).toBeVisible({ timeout: 30_000 });
    await expect(chat(owner.page)).not.toContainText("Check the page");
    // On a phone the page list is behind the chat, whose conversation stays while it is closed.
    if (phone()) await chat(owner.page).getByRole("button", { name: "Close chat" }).click();
    await titledPage(owner.page, "Ferry app");
    await say(owner.page, "Rename this page [[before]]");
    const warned = chat(owner.page).getByRole("region", { name: "Proposed: Rename “Plan” to “Named by the stand-in”" }).last();
    await expect(warned).toContainText("Check the page: this is for “Plan”, not the page you had open when you asked.", { timeout: 30_000 });
    await warned.getByRole("button", { name: "Discard" }).click();
    await expect(warned).not.toContainText("Check the page");
    expect(await query("SELECT title FROM app.page WHERE workspace_id = $1 AND id = $2", [workspaceId, planId])).toEqual([{ title: "Plan" }]);
  });
});

test.describe("positive: an answer that names things by id", () => {
  test("shows the page by its title, as a link, bold as bold, and no id", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "Add a page [[ids]]");
    const words = chat(owner.page).locator(".chat-text");
    await expect(words).toHaveText('I proposed "LLMs" under the page you have open (Plan). Review the proposal and apply it.', { timeout: 30_000 });
    await expect(words.locator("strong")).toHaveText('"LLMs"');
    await expect(words.getByRole("link", { name: "Plan" })).toBeVisible();
  });
});

test.describe("positive: a sign that chat is working", () => {
  test("shows from Send until the answer ends, and on what opens chat while it is closed", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    const line = chat(owner.page).locator(".chat-working");
    // Four characters every 400 ms: over a minute, for a slow machine to close the panel in and open it again.
    await say(owner.page, `[[slow]] ${"one two three four five ".repeat(30)}`);
    await expect(line).toBeVisible({ timeout: 30_000 });
    await expect(line.locator(".working-time")).toHaveText(/^\d+s$/, { timeout: 30_000 });
    await chat(owner.page).getByRole("button", { name: "Close chat" }).click();
    const opener = phone() ? owner.page.locator(".drawer-button") : owner.page.locator(".chat-button");
    await expect(opener.locator(".working-dots")).toBeVisible();
    await openChat(owner.page);
    await chat(owner.page).getByRole("button", { name: "Stop" }).click();
    await expect(line).toHaveCount(0);
    await chat(owner.page).getByRole("button", { name: "Close chat" }).click();
    await expect(opener.locator(".working-dots")).toHaveCount(0);
  });
});

test.describe("a new database", () => {
  const card = (page: Page) => chat(page).getByRole("region", { name: "Proposed: New database “People from the stand-in”" });
  const pages = async (workspaceId: string) => (await query<{ n: number }>("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [workspaceId]))[0]!.n;

  test("positive: its card shows the table, Apply makes all of it, and another member sees it", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
    const before = await pages(workspaceId);
    await say(owner.page, "A table of people, make 10 rows. [[table]]");
    await expect(card(owner.page)).toContainText("6 rows: the first 5 are shown", { timeout: 30_000 });
    await expect(card(owner.page)).toContainText("You asked for 10 rows. This has 6.");
    await expect(card(owner.page).getByRole("rowheader")).toHaveText(["Ada", "Bo", "Cy", "Di", "Ed"]);
    // A wide table scrolls within its card; the panel doesn't.
    const over = (el: Element) => el.scrollWidth - el.clientWidth;
    const rows = card(owner.page).locator(".new-table-scroll");
    await rows.locator("td").first().evaluate((el) => (el.style.minWidth = "900px"));
    await rows.locator("td").first().evaluate((el) => (el.style.maxWidth = "none"));
    expect(await rows.evaluate(over)).toBeGreaterThan(100);
    expect(await chat(owner.page).locator(".chat-log").evaluate(over)).toBeLessThanOrEqual(1);
    // With the keyboard, too, where there is one. Held as long as a person's press is: WebKit on a Mac scrolls while the
    // key is down, and not at all for one let go at once.
    if (!phone()) {
      await rows.focus();
      await owner.page.keyboard.press("ArrowRight", { delay: 100 });
      await expect.poll(() => rows.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    }
    expect(await pages(workspaceId)).toBe(before);
    await card(owner.page).getByRole("button", { name: "Apply" }).click();
    await expect(card(owner.page)).toContainText("Applied.", { timeout: 30_000 });
    expect(await pages(workspaceId)).toBe(before + 7);
    await card(owner.page).getByRole("link", { name: "Open it" }).click();
    await expect(owner.page.getByText("Flo")).toBeVisible({ timeout: 30_000 });
    await (await openSidebar(mel.page)).getByRole("link", { name: "People from the stand-in" }).click({ timeout: 30_000 });
    await expect(mel.page.getByText("Flo")).toBeVisible({ timeout: 30_000 });
    await expect(mel.page.getByText("Bergen, Vest")).toBeVisible();
  });

  test("negative: a table with a slip in it is mended before it is shown, once, and Discard makes nothing", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    const before = await pages(workspaceId);
    await say(owner.page, "A table of people [[damaged]]");
    await expect(card(owner.page)).toHaveCount(1, { timeout: 30_000 });
    await expect(card(owner.page)).toContainText("6 rows");
    await card(owner.page).getByRole("button", { name: "Discard" }).click();
    await expect(card(owner.page).getByRole("button", { name: "Apply" })).toHaveCount(0);
    expect(await pages(workspaceId)).toBe(before);
  });

  test("edge case: a tab from before the release isn't offered one", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    // Without a word of databases, as an older app asks. In the page, since WebKit keeps a header that a route takes out.
    await owner.page.addInitScript(() => {
      const send = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const headers = new Headers(init?.headers);
        headers.delete("x-chat-shows");
        return send(input, { ...init, headers });
      };
    });
    await owner.page.reload();
    await expect(editor(owner.page)).toContainText("launch on monday", { timeout: 30_000 });
    const before = await pages(workspaceId);
    await say(owner.page, "A table of people [[table]]");
    // The line under an answer that is done and has no card. Not its words: a claim with no card is taken back at once.
    await expect(chat(owner.page).locator(".chat-nothing")).toBeVisible({ timeout: 30_000 });
    await expect(chat(owner.page).getByRole("region", { name: /^Proposed/ })).toHaveCount(0);
    expect(await pages(workspaceId)).toBe(before);
  });
});

test.describe("a page and the pages inside it, in one answer (decision 0173)", () => {
  const family = (workspaceId: string) => query<{ title: string; parent: string | null; scope: string }>("SELECT p.title, u.title AS parent, p.scope FROM app.page p LEFT JOIN app.page u ON u.id = p.parent_id WHERE p.workspace_id = $1 AND p.title IN ('Animals', 'Cats', 'Dogs', 'Kittens') ORDER BY p.title", [workspaceId]);
  const card = (page: Page, title: string) => chat(page).getByRole("region", { name: new RegExp(`^Proposed: New page “${title}”`) });

  test("positive: one press makes them all, each under the one it goes inside", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "A page on animals with pages in it [[family]]");
    await expect(card(owner.page, "Kittens")).toContainText("This goes inside “Cats”", { timeout: 30_000 });
    await expect(card(owner.page, "Cats").getByRole("button", { name: "Apply", exact: true })).toBeDisabled();
    expect(await family(workspaceId)).toEqual([]);
    await card(owner.page, "Animals").getByRole("button", { name: "Apply all 4 pages" }).click();
    await expect(chat(owner.page).getByText("Applied.")).toHaveCount(4, { timeout: 30_000 });
    expect(await family(workspaceId)).toEqual([
      { title: "Animals", parent: null, scope: "workspace" },
      { title: "Cats", parent: "Animals", scope: "workspace" },
      { title: "Dogs", parent: "Animals", scope: "workspace" },
      { title: "Kittens", parent: "Cats", scope: "workspace" },
    ]);
    await card(owner.page, "Kittens").getByRole("link", { name: "Open it" }).click();
    await expect(editor(owner.page)).toContainText("All about kittens", { timeout: 30_000 });
  });

  test("negative: a page above that is discarded leaves those inside it unmade, and one can go to Private's top", async ({ browser }) => {
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "A private page on animals with pages in it [[family]] [[private]]");
    await expect(card(owner.page, "Animals").getByRole("button", { name: "Apply all 4 pages" })).toBeVisible({ timeout: 30_000 });
    await card(owner.page, "Animals").getByRole("button", { name: "Discard" }).click();
    await expect(card(owner.page, "Dogs")).toContainText("which isn't being made");
    await card(owner.page, "Dogs").getByRole("button", { name: "Put it at the top of your Private pages instead" }).click();
    await card(owner.page, "Dogs").getByRole("button", { name: "Apply", exact: true }).click();
    await expect(card(owner.page, "Dogs")).toContainText("Applied.", { timeout: 30_000 });
    expect(await family(workspaceId)).toEqual([{ title: "Dogs", parent: null, scope: "private" }]);
  });

  test("a model that thinks aloud is only heard when it answers", async ({ browser }) => {
    const { invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    await planWith(owner.page, "launch on monday");
    await say(owner.page, "What is written about refunds? [[aloud]]");
    await expect(chat(owner.page).locator(".chat-text")).toHaveText("Refunds take 14 days.", { timeout: 30_000 });
    await expect(chat(owner.page).getByRole("alert")).toHaveCount(0);
  });
});
