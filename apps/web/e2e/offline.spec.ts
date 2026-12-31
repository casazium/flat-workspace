import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, madePage, networkSwitch, newContext, newWorkspace, openScreen, openSidebar, pageAction, saved, signIn, startNew, type } from "./helpers.ts";
import { inviteFrom, ownerAndGuest, query, shareWithGus, sidebar, titledPage, visit } from "./sharing.ts";

/**
 * Offline and revocation edge cases end to end (M2 PR 14c): two browsers that change pages offline converge once both
 * reconnect; a member removed with a change the server will never take at the head of their upload queue still loses
 * the workspace; and a guest dropped from edit to view with unsaved text keeps the page, read-only, and gets the text
 * back to keep.
 */

test.afterEach(closeContexts);

/** The workspace's pages as `page` lists them in its sidebar: one line per page, indented by depth. */
const outline = (page: Page) =>
  sidebar(page).evaluate((nav) => {
    const lines: string[] = [];
    const walk = (ul: Element, depth: number) => {
      for (const li of ul.children) {
        lines.push(`${"  ".repeat(depth)}${li.querySelector(":scope > .row > a")?.textContent ?? "?"}`);
        const inner = li.querySelector(":scope > ul");
        if (inner !== null) walk(inner, depth + 1);
      }
    };
    const top = [...nav.querySelectorAll("ul")].find((ul) => ul.closest("section.private") === null && ul.parentElement?.closest("ul") === null);
    if (top !== undefined) walk(top, 0);
    return lines;
  });

/** The same pages as the server has them, in the same form, but sorted at each level (the sidebar's own order is checked against the other browser). */
async function serverOutline(workspaceId: string): Promise<string[]> {
  const rows = await query<{ id: string; parent: string | null; title: string }>(
    "SELECT id, parent_id AS parent, title FROM app.page WHERE workspace_id = $1 AND scope = 'workspace' AND trashed_at IS NULL",
    [workspaceId],
  );
  const lines: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const r of rows.filter((x) => x.parent === parent).sort((a, b) => a.title.localeCompare(b.title))) {
      lines.push(`${"  ".repeat(depth)}${r.title}`);
      walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines;
}
/** An outline with each level's lines sorted, to compare with `serverOutline`. */
function sorted(lines: string[]): string[] {
  type Node = { title: string; children: Node[] };
  const root: Node[] = [];
  const stack: Node[][] = [root];
  for (const line of lines) {
    const depth = (line.length - line.trimStart().length) / 2;
    const node = { title: line.trim(), children: [] };
    stack[depth]!.push(node);
    stack[depth + 1] = node.children;
    stack.length = depth + 2;
  }
  const out: string[] = [];
  const walk = (nodes: Node[], depth: number) => {
    for (const n of [...nodes].sort((a, b) => a.title.localeCompare(b.title))) {
      out.push(`${"  ".repeat(depth)}${n.title}`);
      walk(n.children, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

async function rename(page: Page, title: string) {
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
  await expect(sidebar(page).getByRole("link", { name: title, exact: true })).toBeVisible();
}
/** Opens the page called `title` from the sidebar. */
async function open(page: Page, title: string) {
  await (await openSidebar(page)).getByRole("link", { name: title, exact: true }).click();
  await expect(page.getByLabel("Page title")).toHaveValue(title);
}
/** Moves the open page inside the page `parentId` with the move dialog. */
async function moveInside(page: Page, parentId: string) {
  await pageAction(page, "Move");
  const dialog = page.getByRole("dialog", { name: /^Move / });
  await dialog.getByLabel("Move to").selectOption(`workspace:${parentId}`);
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}
/** A new top-level page called `title`, made on the device: offline, the server can't save it yet. */
async function offlinePage(page: Page, title: string) {
  await startNew(page, "New page");
  await madePage(page);
  await expect(page.getByLabel("Page title")).toHaveValue("");
  await rename(page, title);
}
/** A new page called `title` inside the page called `parent`, made from the sidebar. */
async function pageInside(page: Page, parent: string, title: string) {
  await (await openSidebar(page)).getByRole("link", { name: parent, exact: true }).hover();
  await (await openSidebar(page)).getByRole("button", { name: `New page inside ${parent}` }).click();
  await madePage(page);
  await expect(page.getByLabel("Page title")).toHaveValue("");
  await rename(page, title);
}
/** Ada and Grace, two members of a new workspace, each in their own browser, with network switches. */
async function twoMembers(browser: Parameters<typeof signIn>[0]) {
  const { workspaceId, invite } = newWorkspace();
  const ada = await signIn(browser, invite, "Ada");
  const grace = await signIn(browser, invite, "Grace");
  return { workspaceId, ada, grace, adaNet: await networkSwitch(ada.context), graceNet: await networkSwitch(grace.context) };
}
/** Pages with these titles, made by `page` and seen in `other`'s sidebar; returns their ids by title. */
async function pages(page: Page, other: Page, titles: string[]): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const t of titles) ids[t] = await titledPage(page, t);
  for (const t of titles) await expect(sidebar(other).getByRole("link", { name: t, exact: true })).toBeVisible({ timeout: 30_000 });
  return ids;
}
const placeOf = async (id: string) => (await query<{ parent: string | null; title: string }>("SELECT parent_id AS parent, title FROM app.page WHERE id = $1", [id]))[0];

test.describe("positive", () => {
  test("two browsers rename, move and create pages offline, and converge once both reconnect", async ({ browser }) => {
    const { workspaceId, ada, grace, adaNet, graceNet } = await twoMembers(browser);
    const ids = await pages(ada.page, grace.page, ["Alpha", "Beta", "Gamma"]);
    await adaNet.off();
    await graceNet.off();
    // Ada renames Alpha and makes a page; Grace moves Alpha inside Beta, renames Gamma and makes a page inside Beta.
    await open(ada.page, "Alpha");
    await rename(ada.page, "Alpha ✓");
    await offlinePage(ada.page, "From Ada");
    await open(grace.page, "Alpha");
    await moveInside(grace.page, ids.Beta!);
    await open(grace.page, "Gamma");
    await rename(grace.page, "Gamma ✓");
    await pageInside(grace.page, "Beta", "From Grace");
    // Each has only their own changes.
    expect(sorted(await outline(ada.page))).toEqual(["Alpha ✓", "Beta", "From Ada", "Gamma"]);
    expect(sorted(await outline(grace.page))).toEqual(["Beta", "  Alpha", "  From Grace", "Gamma ✓"]);
    await adaNet.on();
    await graceNet.on();
    // Ada's rename and Grace's move are different fields of Alpha, so both stand.
    const both = ["Beta", "  Alpha ✓", "  From Grace", "From Ada", "Gamma ✓"];
    await expect.poll(() => serverOutline(workspaceId), { timeout: 30_000 }).toEqual(both);
    await expect.poll(async () => sorted(await outline(ada.page)), { timeout: 30_000 }).toEqual(both);
    await expect.poll(async () => sorted(await outline(grace.page)), { timeout: 30_000 }).toEqual(both);
    // The same order too, not only the same pages.
    expect(await outline(ada.page)).toEqual(await outline(grace.page));
    await expect(ada.page.getByRole("region", { name: "Couldn't save" })).toHaveCount(0);
    await expect(grace.page.getByRole("region", { name: "Couldn't save" })).toHaveCount(0);
  });
});

test.describe("negative", () => {
  test("two offline moves that together make a cycle: the later is refused and listed, and both browsers agree without a cycle", async ({ browser }) => {
    const { workspaceId, ada, grace, adaNet, graceNet } = await twoMembers(browser);
    const ids = await pages(ada.page, grace.page, ["Pen", "Quill"]);
    await adaNet.off();
    await graceNet.off();
    await open(ada.page, "Pen");
    await moveInside(ada.page, ids.Quill!);
    await open(grace.page, "Quill");
    await moveInside(grace.page, ids.Pen!);
    await adaNet.on();
    await expect.poll(() => placeOf(ids.Pen!), { timeout: 30_000 }).toEqual({ parent: ids.Quill, title: "Pen" });
    await graceNet.on();
    const list = grace.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("“Quill”", { timeout: 30_000 });
    const final = ["Quill", "  Pen"];
    await expect.poll(async () => outline(grace.page), { timeout: 30_000 }).toEqual(final);
    await expect.poll(async () => outline(ada.page), { timeout: 30_000 }).toEqual(final);
    expect(await serverOutline(workspaceId)).toEqual(final);
    expect(await placeOf(ids.Quill!)).toEqual({ parent: null, title: "Quill" });
    await expect(ada.page.getByRole("region", { name: "Couldn't save" })).toHaveCount(0);
  });

  test("a member removed with a change the server never takes at the head of their queue still loses the workspace", async ({ browser, browserName }) => {
    // Playwright's WebKit lets the app's upload through a route, even one in place before the page loads, so the
    // poisoned answer can't be made there. The app code is the same in both browsers, and the uploader's giving up is
    // unit tested (src/rows/upload.test.ts).
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't route the app's uploads");
    const { workspaceId, invite } = newWorkspace(false, "E2E Studio", "owner");
    const owner = await signIn(browser, invite, "Olu");
    const planId = await titledPage(owner.page, "Plan");
    await editor(owner.page).click();
    await type(owner.page, "Team plan.");
    await saved(owner.page);
    // Every upload from Grace's device is answered with a 400 once `poisoned` is set: a poisoned transaction.
    let poisoned = false;
    let refusals = 0;
    const grace = await signIn(browser, await inviteFrom(owner.page, "member"), "Grace");
    await grace.context.route("**/api/sync/upload", (route) => {
      if (!poisoned) return route.continue();
      refusals++;
      return route.fulfill({ status: 400, contentType: "application/json", body: '{"error":"poisoned"}' });
    });
    await open(grace.page, "Plan");
    await expect(editor(grace.page)).toContainText("Team plan.", { timeout: 30_000 });
    const copies = () => grace.page.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name?.startsWith("fw1:") ?? false).length);
    await expect.poll(copies, { timeout: 30_000 }).toBeGreaterThan(0);
    poisoned = true;
    await rename(grace.page, "Grace's plan");
    await expect.poll(() => refusals, { timeout: 30_000 }).toBeGreaterThan(0);
    await openScreen(owner.page, "Members");
    await owner.page.getByRole("button", { name: "Remove Grace" }).click();
    await owner.page.getByRole("alertdialog", { name: "Remove Grace" }).getByRole("button", { name: "Remove" }).click();
    await expect(grace.page.getByRole("heading", { name: "No longer in E2E Studio" })).toBeVisible({ timeout: 90_000 });
    await expect.poll(copies, { timeout: 30_000 }).toBe(0);
    expect(await placeOf(planId)).toEqual({ parent: null, title: "Plan" });
    expect(await query("SELECT removed_at IS NOT NULL AS removed FROM app.workspace_member WHERE workspace_id = $1 AND user_id <> (SELECT created_by FROM app.page WHERE id = $2)", [workspaceId, planId])).toEqual([{ removed: true }]);
  });
});

test.describe("edge cases", () => {
  test("the same page renamed offline in both browsers takes the later upload's title in both", async ({ browser }) => {
    const { ada, grace, adaNet, graceNet } = await twoMembers(browser);
    const ids = await pages(ada.page, grace.page, ["Draft"]);
    await adaNet.off();
    await graceNet.off();
    await open(ada.page, "Draft");
    await rename(ada.page, "Ada's draft");
    await open(grace.page, "Draft");
    await rename(grace.page, "Grace's draft");
    await adaNet.on();
    await expect.poll(async () => (await placeOf(ids.Draft!))?.title, { timeout: 30_000 }).toBe("Ada's draft");
    await graceNet.on();
    await expect.poll(async () => (await placeOf(ids.Draft!))?.title, { timeout: 30_000 }).toBe("Grace's draft");
    await expect(sidebar(ada.page).getByRole("link", { name: "Grace's draft", exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(sidebar(ada.page).getByRole("link", { name: "Ada's draft", exact: true })).toHaveCount(0);
    expect(await outline(grace.page)).toEqual(["Grace's draft"]);
  });

  test("a guest dropped from edit to view while offline, with unsaved text, keeps the page read-only and gets the text back", async ({ browser }) => {
    // Installed before Gus's tab loads: the app opens its one sync socket then, and only sockets opened after the
    // switch can be cut.
    let gusNet: Awaited<ReturnType<typeof networkSwitch>> | undefined;
    const { owner, gus, planId } = await ownerAndGuest(browser, async (page) => {
      gusNet = await networkSwitch(page.context());
    });
    const dialog = await shareWithGus(owner.page, "edit");
    await open(gus.page, "Plan");
    await editor(gus.page).click();
    await type(gus.page, "Agreed.");
    await saved(gus.page);
    await gusNet!.off();
    // Cut off: the page is no longer open on the server.
    await expect(gus.page.getByRole("status").filter({ hasText: /^(Offline\. |Connecting…)/ })).toBeVisible({ timeout: 30_000 });
    await editor(gus.page).click();
    await gus.page.keyboard.press("End");
    await type(gus.page, " Written while offline.");
    await dialog.getByLabel("Access for Gus").selectOption("view");
    await expect.poll(() => levelOf(planId), { timeout: 30_000 }).toBe("view");
    await gusNet!.on();
    // The connection was closed when access changed, so the server meets the edits at view level and refuses them.
    await textComesBack(gus.page, owner.page, planId, "Some edits on this device couldn't be saved, so the page was reloaded from the server.");
  });

  test("a guest dropped from edit to view while offline gets the text back too when the page was closed and opened again before reconnecting", async ({ browser }) => {
    // Installed before Gus's tab loads: the app opens its one sync socket then, and only sockets opened after the
    // switch can be cut.
    let gusNet: Awaited<ReturnType<typeof networkSwitch>> | undefined;
    const { owner, gus, planId } = await ownerAndGuest(browser, async (page) => {
      gusNet = await networkSwitch(page.context());
    });
    const dialog = await shareWithGus(owner.page, "edit");
    await open(gus.page, "Plan");
    await editor(gus.page).click();
    await type(gus.page, "Agreed.");
    await saved(gus.page);
    await gusNet!.off();
    // Cut off: the page is no longer open on the server.
    await expect(gus.page.getByRole("status").filter({ hasText: /^(Offline\. |Connecting…)/ })).toBeVisible({ timeout: 30_000 });
    await editor(gus.page).click();
    await gus.page.keyboard.press("End");
    await type(gus.page, " Written while offline.");
    // Opened again from this device's copy, the words are from an earlier opening of the page, not from this one.
    await (await openSidebar(gus.page)).getByRole("link", { name: /^Inbox/ }).click();
    await expect(editor(gus.page)).toHaveCount(0);
    await open(gus.page, "Plan");
    await expect(editor(gus.page)).toContainText("Agreed. Written while offline.");
    await dialog.getByLabel("Access for Gus").selectOption("view");
    await expect.poll(() => levelOf(planId), { timeout: 30_000 }).toBe("view");
    await gusNet!.on();
    // The connection was closed when access changed, so the server meets the edits at view level and refuses them.
    await textComesBack(gus.page, owner.page, planId, "Some edits on this device couldn't be saved, so the page was reloaded from the server.");
  });

  test("a guest dropped from edit to view while connected, with edits not yet sent, keeps the page read-only and gets the text back", async ({ browser }) => {
    // Gus's sync connection stays open, but from a point on, what his app sends goes nowhere, until the server closes
    // the page's session (Hocuspocus's message type 7). The app opens one socket for the tab, so the route is in place
    // before Gus's page loads; the page reopens on the same socket.
    let hold = false;
    let dropped = 0;
    const { owner, gus, planId } = await ownerAndGuest(browser, (page) =>
      page.context().routeWebSocket(/\/sync/, (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((m) => {
          if (hold) dropped++;
          else server.send(m);
        });
        server.onMessage((m) => {
          if (typeof m !== "string" && messageType(m) === 7) hold = false;
          ws.send(m);
        });
      }),
    );
    const dialog = await shareWithGus(owner.page, "edit");
    await open(gus.page, "Plan");
    await editor(gus.page).click();
    await type(gus.page, "Agreed.");
    await saved(gus.page);
    hold = true;
    await gus.page.keyboard.press("End");
    await type(gus.page, " Written but not sent.");
    await expect.poll(() => dropped).toBeGreaterThan(0);
    await expect(gus.page.getByText("Saving…")).toBeVisible();
    await dialog.getByLabel("Access for Gus").selectOption("view");
    // The server closes the open connection with "view only" (4430); the app reopens it read-only.
    await textComesBack(gus.page, owner.page, planId, "Your access to this page changed before some edits on this device were saved, so the page was reloaded from the server.", "Agreed. Written but not sent.", "Written but not sent.");
  });
});

/** A sync message's type: it follows the document's name, a length-prefixed string. */
function messageType(message: Buffer): number | null {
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

const levelOf = async (pageId: string) => (await query<{ level: string }>("SELECT level FROM app.page_share WHERE page_id = $1", [pageId]))[0]?.level;

/**
 * Checks `gus` has the page open read-only at the server's text, with a notice saying `because` that offers the text
 * the device had, and that the owner's copy never got the unsaved part.
 */
async function textComesBack(gus: Page, owner: Page, planId: string, because: string, all = "Agreed. Written while offline.", unsaved = "Written while offline.") {
  const notice = gus.getByRole("alert").filter({ hasText: "The text this device had is kept here until you dismiss it." });
  await expect(notice).toBeVisible({ timeout: 30_000 });
  await expect(notice).toContainText(because);
  await expect(gus.getByLabel("Page title")).toHaveValue("Plan");
  await expect(editor(gus)).toHaveAttribute("contenteditable", "false", { timeout: 30_000 });
  await expect(editor(gus)).toContainText("Agreed.");
  await expect(editor(gus)).not.toContainText(unsaved);
  await expect(gus.getByText("View only. You can read this page but not change it.")).toBeVisible();
  const [download] = await Promise.all([gus.waitForEvent("download"), notice.getByRole("button", { name: "Download the text" }).click()]);
  expect(await readFile((await download.path())!, "utf8")).toContain(all);
  await visit(owner, `/p/${planId}`);
  await expect(editor(owner)).toContainText("Agreed.", { timeout: 30_000 });
  await expect(editor(owner)).not.toContainText(unsaved);
  expect(await levelOf(planId)).toBe("view");
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
}

/** Decision 0197: with nothing saved on the device, the app says so and opens by itself; an installed one has no reload. */
test.describe("can't open", () => {
  test("opened with no network while signed out, the app says so, and asks to sign in once it's back, with no reload", async ({ browser, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit doesn't run service workers");
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await page.evaluate(() => navigator.serviceWorker.ready);
    await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Can't connect" })).toBeVisible();
    await expect(page.getByText("no pages are saved on this device")).toBeVisible();
    await page.evaluate(() => Object.assign(window, { sameLoad: true }));
    // Still offline: the button tries, and the screen stays.
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("main").getByRole("status")).toHaveText("Still can't open.");
    await expect(page.getByRole("heading", { name: "Can't connect" })).toBeVisible();
    await context.setOffline(false);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    expect(await page.evaluate(() => "sameLoad" in window)).toBe(true);
  });

  test("a server that fails is said, and Try again opens the workspace once it answers", async ({ browser }) => {
    const { invite } = newWorkspace(true);
    // Without the service worker: in WebKit, a page it controls asks past `page.route`.
    const { page } = await signIn(browser, invite, "Ada", undefined, undefined, { serviceWorkers: "block" });
    await page.route("**/api/account", (route) => route.fulfill({ status: 503, json: { error: "down for a moment" } }));
    await page.reload();
    await expect(page.getByRole("heading", { name: "Can't open the workspace" })).toBeVisible();
    await expect(page.getByText("down for a moment")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.unroute("**/api/account");
    await page.getByRole("button", { name: "Try again" }).click();
    await openSidebar(page);
    await expect(page.getByRole("link", { name: /Welcome/ })).toBeVisible();
  });
});
