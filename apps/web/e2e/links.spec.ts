import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newContext, newWorkspace, saved, signIn, type } from "./helpers.ts";
import { query, sidebar, titledPage, visit } from "./sharing.ts";

/**
 * Read-only links (M2 PRs 12a-12d; acceptance in PR 14a): a link opens its page for someone not signed in, live and
 * read-only, shows them nobody's presence, and stops working when it is revoked or links are turned off.
 */

test.afterEach(closeContexts);

const GONE = "This link doesn't work. It may have been turned off, or the page removed. Ask whoever sent it for a new one.";

/** An owner with a page called "Plan" holding `text`, and a link to it made in the share dialog. Returns the link's path. */
async function ownerWithLink(browser: Parameters<typeof signIn>[0], text = "Ship in week 14.") {
  const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
  const owner = await signIn(browser, invite, "Olu");
  const planId = await titledPage(owner.page, "Plan");
  await editor(owner.page).click();
  await type(owner.page, text);
  await saved(owner.page);
  await owner.page.getByRole("button", { name: "Share" }).click();
  const dialog = owner.page.getByRole("dialog", { name: "Share “Plan”" });
  await dialog.getByRole("button", { name: "Make a link" }).click();
  const link = new URL(await dialog.getByLabel("Link", { exact: true }).inputValue());
  // The link is live once the server has it.
  await expect.poll(async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM app.page_link WHERE page_id = $1 AND revoked_at IS NULL", [planId]))[0]!.n, { timeout: 30_000 }).toBe(1);
  return { workspaceId, owner, planId, dialog, link: link.pathname + link.hash };
}

/** Someone with no account, in a browser of their own, opening the link. */
async function viewer(browser: Parameters<typeof signIn>[0], link: string, before: (page: Page) => void = () => {}) {
  const context = await newContext(browser);
  const page = await context.newPage();
  before(page);
  await page.goto(link);
  return page;
}

/**
 * Counts the sync messages a page receives, and how many carry presence. A message's type follows the document's
 * name, a length-prefixed string; presence (Hocuspocus's awareness) is type 1. Install before the page opens.
 */
function presenceSeen(page: Page): { messages: number; presence: number } {
  const seen = { messages: 0, presence: 0 };
  page.on("websocket", (ws) => {
    if (!new URL(ws.url()).pathname.startsWith("/sync")) return;
    ws.on("framereceived", ({ payload }) => {
      if (typeof payload === "string") return;
      seen.messages++;
      if (messageType(payload) === 1) seen.presence++;
    });
  });
  return seen;
}
function messageType(message: Uint8Array): number | null {
  let at = 0;
  const varUint = (): number | null => {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      if (at >= message.length) return null;
      const byte = message[at++]!;
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    return null;
  };
  const length = varUint();
  if (length === null) return null;
  at += length;
  return varUint();
}

test.describe("positive", () => {
  test("a link opens its page without signing in, read-only, and follows the owner's edits live", async ({ browser }) => {
    const { owner, link } = await ownerWithLink(browser);
    const page = await viewer(browser, link);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Plan");
    await expect(editor(page)).toHaveText("Ship in week 14.", { timeout: 30_000 });
    // Nothing of the workspace: no sidebar, no sign-in.
    await expect(page.getByRole("navigation", { name: "Pages" })).toHaveCount(0);
    await expect(editor(page)).toHaveAttribute("contenteditable", "false");
    await editor(page).click();
    await page.keyboard.type("vandal");
    await expect(editor(page)).toHaveText("Ship in week 14.");
    // The owner keeps writing; the link shows it as it happens.
    await editor(owner.page).click();
    await owner.page.keyboard.press("End");
    await type(owner.page, " Then launch.");
    await expect(editor(page)).toHaveText("Ship in week 14. Then launch.", { timeout: 30_000 });
    expect(await editor(owner.page).textContent()).not.toContain("vandal");
  });
});

test.describe("negative", () => {
  test("a revoked link closes the page it has open, and doesn't open again", async ({ browser }) => {
    const { dialog, planId, link } = await ownerWithLink(browser);
    const page = await viewer(browser, link);
    await expect(editor(page)).toHaveText("Ship in week 14.", { timeout: 30_000 });
    await dialog.getByRole("button", { name: "Revoke the link made by you" }).click();
    await expect.poll(async () => (await query<{ n: number }>("SELECT count(*)::int AS n FROM app.page_link WHERE page_id = $1 AND revoked_at IS NOT NULL", [planId]))[0]!.n, { timeout: 30_000 }).toBe(1);
    await expect(page.getByRole("alert")).toHaveText(GONE, { timeout: 30_000 });
    await expect(editor(page)).toHaveCount(0);
    const again = await viewer(browser, link);
    await expect(again.getByRole("heading", { name: "Link not available" })).toBeVisible({ timeout: 30_000 });
    await expect(again.getByRole("alert")).toHaveText(GONE);
    await expect(editor(again)).toHaveCount(0);
  });

  test("a link's viewer gets no presence, while a member on the same page does", async ({ browser }) => {
    const { owner, planId, link, dialog } = await ownerWithLink(browser);
    // A second member opens the page too, so presence is flowing on it.
    await dialog.getByRole("button", { name: "Done" }).click();
    await sidebar(owner.page).getByRole("link", { name: "Members" }).click();
    await owner.page.getByLabel("Invite as").selectOption("member");
    await owner.page.getByRole("button", { name: "Make an invite link" }).click();
    const url = new URL(await owner.page.getByLabel("Invite link").inputValue());
    const invite = url.pathname + url.hash;
    await visit(owner.page, `/p/${planId}`);
    await saved(owner.page);
    let graceSeen = { messages: 0, presence: 0 };
    const grace = await signIn(browser, invite, "Grace", undefined, (p) => {
      graceSeen = presenceSeen(p);
    });
    await visit(grace.page, `/p/${planId}`);
    await saved(grace.page);
    let seen = { messages: 0, presence: 0 };
    const page = await viewer(browser, link, (p) => {
      seen = presenceSeen(p);
    });
    await expect(editor(page)).toHaveText("Ship in week 14.", { timeout: 30_000 });
    // Both members type, which sends presence with every change.
    await editor(owner.page).click();
    await type(owner.page, " a");
    await editor(grace.page).click();
    await type(grace.page, " b");
    await expect(editor(page)).toContainText("b", { timeout: 30_000 });
    await expect.poll(() => graceSeen.presence, { timeout: 30_000 }).toBeGreaterThan(0);
    expect(seen.messages).toBeGreaterThan(0);
    expect(seen.presence).toBe(0);
  });
});

test.describe("edge cases", () => {
  test("turning links off closes an open viewer and stops the link opening; turning them on opens it again", async ({ browser }) => {
    const { owner, workspaceId, link, dialog } = await ownerWithLink(browser);
    const page = await viewer(browser, link);
    await expect(editor(page)).toHaveText("Ship in week 14.", { timeout: 30_000 });
    await dialog.getByRole("button", { name: "Done" }).click();
    await sidebar(owner.page).getByRole("link", { name: "Links" }).click();
    const allow = owner.page.getByLabel("Let members share pages by link");
    // The switch follows the workspace's row, which changes once the write comes back through sync.
    await allow.click();
    await expect(allow).not.toBeChecked({ timeout: 30_000 });
    await expect.poll(async () => (await query<{ on: boolean }>("SELECT links_enabled AS on FROM app.workspace WHERE id = $1", [workspaceId]))[0]!.on, { timeout: 30_000 }).toBe(false);
    await expect(page.getByRole("alert")).toHaveText(GONE, { timeout: 30_000 });
    const off = await viewer(browser, link);
    await expect(off.getByRole("heading", { name: "Link not available" })).toBeVisible({ timeout: 30_000 });
    await allow.click();
    await expect(allow).toBeChecked({ timeout: 30_000 });
    await expect.poll(async () => (await query<{ on: boolean }>("SELECT links_enabled AS on FROM app.workspace WHERE id = $1", [workspaceId]))[0]!.on, { timeout: 30_000 }).toBe(true);
    const on = await viewer(browser, link);
    await expect(editor(on)).toHaveText("Ship in week 14.", { timeout: 30_000 });
  });
});
