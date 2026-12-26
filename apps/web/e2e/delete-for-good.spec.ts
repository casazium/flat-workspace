import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, networkSwitch, newWorkspace, openSidebar, pageAction, saved, signIn, startNew, type } from "./helpers.ts";
import { inviteFrom, pageIdOf, query, titledPage } from "./sharing.ts";

/**
 * Deleting pages in the trash for good, on the whole stack (docs/design/delete-for-good.md, part 2; decision 0164): two
 * people, what one deletes going from the other's device, and words the other had written offline accounted for.
 */
test.afterEach(closeContexts);

const openTrash = async (page: Page) => (await openSidebar(page)).getByRole("link", { name: "Trash" }).click();
const lines = (page: Page, name = "Pages in the trash") => page.getByRole("list", { name, exact: true }).getByRole("listitem");
const link = async (page: Page, name: string) => (await openSidebar(page)).getByRole("link", { name, exact: true });
const there = async (id: string) => (await query("SELECT 1 FROM app.page WHERE id = $1", [id])).length;
/** Waits until the server has the page in its trash. */
const trashedThere = (id: string) => expect.poll(async () => (await query<{ t: boolean }>("SELECT trashed_at IS NOT NULL AS t FROM app.page WHERE id = $1", [id]))[0]?.t, { timeout: 30_000 }).toBe(true);
/** Puts a file on one page, shown on another too, as a copied picture is. */
async function sharedFile(from: string, on: string): Promise<string> {
  const id = `a_${from.slice(2)}`;
  await query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, name, media_type, size) SELECT $1, workspace_id, id, repeat('0', 64), 'x.png', 'image/png', 1 FROM app.page WHERE id = $2", [id, from]);
  await query("INSERT INTO app.attachment_shown (attachment_id, page_id) VALUES ($1, $2)", [id, on]);
  return id;
}

test.describe("positive", () => {
  test("a page deleted for good goes from everyone's device, and words written in it offline are accounted for", async ({ browser }, info) => {
    const { invite } = newWorkspace(false, "Trash Room", "owner");
    const { page: olive } = await signIn(browser, invite, "Olive");
    const home = await titledPage(olive, "Home");
    const plan = await titledPage(olive, "Plan");
    await type(olive, "first words");
    await saved(olive);
    let network!: Awaited<ReturnType<typeof networkSwitch>>;
    const { page: ben } = await signIn(browser, await inviteFrom(olive, "member"), "Ben", undefined, async (page) => void (network = await networkSwitch(page.context())));
    await (await link(ben, "Plan")).click({ timeout: 30_000 });
    await expect(editor(ben)).toContainText("first words", { timeout: 30_000 });
    await saved(ben);
    await network.off();
    await editor(ben).locator("p", { hasText: "first words" }).click();
    await ben.keyboard.type("offline ");
    await expect(editor(ben)).toContainText("offline");

    await (await link(olive, "Plan")).click();
    await pageAction(olive, "Move to trash");
    await trashedThere(plan);
    const file = await sharedFile(plan, home);
    await openTrash(olive);
    await lines(olive).getByRole("button", { name: "Delete for good Plan" }).click();
    const ask = olive.getByRole("alertdialog", { name: "Delete “Plan” for good?" });
    await expect(ask).toContainText("1 picture or file is also on another page, and stays there.", { timeout: 30_000 });
    await expect(ask.getByRole("button", { name: "Cancel" })).toBeFocused();
    await olive.screenshot({ path: info.outputPath("ask.png") });
    await ask.getByRole("button", { name: "Delete for good" }).click();
    await expect(olive.getByText("“Plan” was deleted for good.")).toBeVisible();
    await expect(olive.getByText("The trash is empty.")).toBeVisible();
    expect(await there(plan)).toBe(0);
    expect(await query("SELECT page_id FROM app.attachment WHERE id = $1", [file])).toHaveLength(1);

    await network.on();
    await expect(ben.getByText("This page isn't in the workspace. It may be in the trash, or deleted for good.")).toBeVisible({ timeout: 30_000 });
    const list = (await openSidebar(ben)).getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("What you'd written offline in “Plan”", { timeout: 30_000 });
    await ben.screenshot({ path: info.outputPath("lost.png") });
    await list.getByRole("button", { name: /^Dismiss/ }).click();
    await expect(list).toHaveCount(0);
    await expect(await link(ben, "Home")).toBeVisible();
  });

  test("an owner empties the trash and keeps their Private pages; a member can delete only their own", async ({ browser }, info) => {
    const { invite } = newWorkspace(false, "Trash Room", "owner");
    const { page: olive } = await signIn(browser, invite, "Olive");
    await titledPage(olive, "Home");
    const trashNew = async (name: string) => {
      const id = await titledPage(olive, name);
      await pageAction(olive, "Move to trash");
      await trashedThere(id);
      return id;
    };
    const one = await trashNew("One");
    const { page: ben } = await signIn(browser, await inviteFrom(olive, "member"), "Ben");
    // Not straight after the first: the app takes a second trashing at once for a double-click's other half.
    const ids = [one, await trashNew("Two")];
    await startNew(ben, "New private page");
    // The page they landed on has an address and a title too: wait for the new one's empty title.
    await expect(ben.getByLabel("Page title")).toHaveValue("");
    await editor(ben).waitFor();
    // Until the server has it, its menu can still gain an item, which moves the others.
    await saved(ben);
    const diary = pageIdOf(ben);
    await ben.getByLabel("Page title").fill("Diary");
    await ben.getByLabel("Page title").press("Enter");
    await pageAction(ben, "Move to trash");
    await trashedThere(diary);
    await openTrash(ben);
    await expect(lines(ben)).toHaveCount(2, { timeout: 30_000 });
    await expect(ben.getByRole("button", { name: /^Delete for good/ })).toHaveCount(1);
    await expect(lines(ben, "Private pages in the trash")).toHaveCount(1);
    await ben.waitForTimeout(400); // A phone's drawer slides away: for the picture alone.
    await ben.screenshot({ path: info.outputPath("trash.png"), fullPage: true });

    await openTrash(olive);
    await expect(lines(olive)).toHaveCount(2);
    await olive.getByRole("button", { name: "Empty trash…" }).click();
    const ask = olive.getByRole("alertdialog", { name: "Empty the trash?" });
    await expect(ask).toContainText("2 pages would go", { timeout: 30_000 });
    await expect(ask.getByRole("button", { name: "Empty trash" })).toBeDisabled();
    // Over everything, a phone's screen included: a press on another trash's button behind it can't be made.
    const hit = await olive.getByRole("button", { name: "Empty trash…", includeHidden: true }).evaluate((b) => {
      const { left, top, width, height } = b.getBoundingClientRect();
      const at = document.elementFromPoint(left + width / 2, top + height / 2);
      return { itself: b.contains(at), over: at?.closest(".dialog-backdrop") !== null };
    });
    expect(hit).toEqual({ itself: false, over: true });
    await ask.getByLabel("Type empty to confirm").fill("empty");
    await olive.screenshot({ path: info.outputPath("empty.png") });
    await ask.getByRole("button", { name: "Empty trash" }).click();
    await expect(olive.getByText("2 items were deleted for good.")).toBeVisible({ timeout: 30_000 });
    expect(await Promise.all([...ids, diary].map(there))).toEqual([0, 0, 1]);
    await expect(lines(ben)).toHaveCount(0, { timeout: 30_000 });
    await lines(ben, "Private pages in the trash").getByRole("button", { name: "Delete for good Diary" }).click();
    await ben.getByRole("alertdialog").getByRole("button", { name: "Delete for good" }).click();
    await expect(ben.getByText("“Diary” was deleted for good.")).toBeVisible({ timeout: 30_000 });
    expect(await there(diary)).toBe(0);
  });
});

test.describe("negative", () => {
  test("a page someone restored since the question opened isn't deleted, and the question says so", async ({ browser }) => {
    const { invite } = newWorkspace(false, "Trash Room", "owner");
    const { page } = await signIn(browser, invite, "Olive");
    await titledPage(page, "Home");
    const plan = await titledPage(page, "Plan");
    await pageAction(page, "Move to trash");
    await trashedThere(plan);
    await openTrash(page);
    await lines(page).getByRole("button", { name: "Delete for good Plan" }).click();
    const ask = page.getByRole("alertdialog");
    await expect(ask.getByRole("button", { name: "Delete for good" })).toBeEnabled({ timeout: 30_000 });
    await query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [plan]);
    await ask.getByRole("button", { name: "Delete for good" }).click();
    await expect(ask).toContainText("It isn't in the trash any more, so nothing was deleted.");
    expect(await there(plan)).toBe(1);
  });
});

test.describe("edge cases", () => {
  test("offline, nothing can be deleted for good, and it says why", async ({ browser }) => {
    const { invite } = newWorkspace(false, "Trash Room", "owner");
    const { page, context } = await signIn(browser, invite, "Olive");
    await titledPage(page, "Home");
    await titledPage(page, "Plan");
    await pageAction(page, "Move to trash");
    await openTrash(page);
    const del = lines(page).getByRole("button", { name: "Delete for good Plan" });
    await expect(del).toBeEnabled();
    await context.setOffline(true);
    await expect(del).toBeDisabled();
    await expect(page.getByText("You're offline. Deleting for good needs a connection.")).toBeVisible();
    await context.setOffline(false);
    await expect(del).toBeEnabled();
  });
});
