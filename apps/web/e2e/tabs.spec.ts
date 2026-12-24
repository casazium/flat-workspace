import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, needsAnotherLoad, networkSwitch, newWorkspace, notificationMail, openScreen, openSidebar, openWorkspaceMenu, saved, signIn, signInWithCode, signOut, type } from "./helpers.ts";
import { query, sidebar, titledPage } from "./sharing.ts";
import { SLACK_STAND_IN, type SentToSlack } from "./slack-stand-in.ts";

/**
 * One person with the app open more than once (decision 0136): two tabs share the browser's session and everything the
 * device keeps, so signing out in one is signing out in both, whatever the other holds; and an email's or a Slack
 * message's link opens in the workspace it's about, whichever one was open last.
 */
const question = (page: Page) => page.getByRole("alertdialog", { name: "Sign out with unsaved changes" });
const signInScreen = (page: Page) => page.getByRole("heading", { name: "Sign in", exact: true });
const titleOf = async (id: string) => (await query<{ title: string }>("SELECT title FROM app.page WHERE id = $1", [id]))[0]?.title;
async function rename(page: Page, title: string): Promise<void> {
  await page.getByLabel("Page title").fill(title);
  await page.getByLabel("Page title").press("Enter");
}
const userIdOf = async (email: string) => (await query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email]))[0]!.id;

/** What the browser still holds that names the person: notes, page copies and their rows, but not which workspace they opened last, which stays for their next sign-in. */
const keptOf = (page: Page, userId: string): Promise<string[]> =>
  page.evaluate(async (id) => {
    const all = [...Object.keys(localStorage), ...(await indexedDB.databases()).map((d) => d.name ?? "")];
    return all.filter((name) => decodeURIComponent(name).includes(id) && !name.startsWith("fw1:workspace:")).sort();
  }, userId);
/**
 * Nothing of the person's is left. Their rows are emptied and their file's deletion asked for as they sign out, but the
 * browser finishes it only when no tab that had it open is still the same load, so one is closed and the other loaded again.
 */
async function nothingLeft(closed: Page, stays: Page, userId: string): Promise<void> {
  await expect.poll(async () => (await keptOf(stays, userId)).filter((name) => !name.startsWith("fw-rows:")), { timeout: 15_000 }).toEqual([]);
  await closed.close();
  await stays.reload();
  await expect(signInScreen(stays)).toBeVisible();
  await expect.poll(() => keptOf(stays, userId), { timeout: 15_000 }).toEqual([]);
}

/** Someone signed in with one page, "Plan", open in both tabs, saved and on the server. */
async function twoTabs(browser: Parameters<typeof signIn>[0]) {
  let network!: Awaited<ReturnType<typeof networkSwitch>>;
  const { invite } = newWorkspace();
  const { context, page: first, email } = await signIn(browser, invite, "Ada", undefined, async (page) => {
    network = await networkSwitch(page.context());
    await page.context().addInitScript(refuseWhileHeld, HOLD);
  });
  const id = await titledPage(first, "Plan");
  await editor(first).click();
  await type(first, "Before.");
  await saved(first);
  await expect.poll(() => titleOf(id), { timeout: 30_000 }).toBe("Plan");
  const second = await context.newPage();
  await second.goto(`/p/${encodeURIComponent(id)}`);
  await expect(editor(second)).toHaveText("Before.", { timeout: 30_000 });
  await saved(second);
  return { first, second, email, id, invite, network, userId: await userIdOf(email) };
}
const HOLD = "e2e:hold-uploads";
/**
 * While HOLD is set, refuses the device's changes alone, as a server that's struggling would, so they wait while all
 * else works; it counts the tries. In the page, since Playwright doesn't see these requests in WebKit.
 */
function refuseWhileHeld(key: string): void {
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const held = localStorage.getItem(key);
    if (held === null || !String(input instanceof Request ? input.url : input).endsWith("/api/sync/upload")) return real(input, init);
    localStorage.setItem(key, String(Number(held) + 1));
    return new Response("{}", { status: 503 });
  };
}
const hold = (page: Page) => page.evaluate((key) => localStorage.setItem(key, "0"), HOLD);
const tried = (page: Page) => page.evaluate((key) => Number(localStorage.getItem(key)), HOLD);
const release = (page: Page) => page.evaluate((key) => localStorage.removeItem(key), HOLD);
/** Every change the server has recorded as this person's. */
const written = async (userId: string) => (await query<{ n: number }>("SELECT count(*)::int AS n FROM app.write_ledger WHERE user_id = $1", [userId]))[0]!.n;

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("signing out in one tab asks about what the other hasn't sent; staying keeps it, and it's sent", async ({ browser }) => {
    needsAnotherLoad();
    const { first, second, id, invite, network } = await twoTabs(browser);
    await network.off();
    await rename(second, "Plan B");
    await editor(second).click();
    await second.keyboard.press("ControlOrMeta+End");
    await type(second, " After.");
    // The other tab has the new title, by which the question names the page.
    await expect((await openSidebar(first)).getByRole("link", { name: "Plan B" })).toBeVisible();

    await signOut(first);
    await expect(question(first)).toContainText("2 changes on this device haven't reached the server yet.", { timeout: 15_000 });
    await expect(question(first)).toContainText("Text written on “Plan B” is waiting.");
    await question(first).getByRole("button", { name: "Stay signed in" }).click();
    await expect(question(first)).toHaveCount(0);
    await expect(editor(second)).toHaveText("Before. After.");

    await network.on();
    await expect.poll(() => titleOf(id), { timeout: 30_000 }).toBe("Plan B");
    await saved(second);
    const { page: grace } = await signIn(browser, invite, "Grace");
    await (await openSidebar(grace)).getByRole("link", { name: "Plan B" }).click();
    await expect(editor(grace)).toHaveText("Before. After.", { timeout: 30_000 });
    // Nothing waits now, so it isn't asked again, and both tabs are signed out.
    await signOut(first);
    await expect(signInScreen(first)).toBeVisible();
    await expect(signInScreen(second)).toBeVisible({ timeout: 10_000 });
  });

  test("the link in an email, and in Slack, opens its page in its own workspace when another is open", async ({ browser }) => {
    needsAnotherLoad();
    const { workspaceId, invite } = newWorkspace(false, "First Studio", "owner");
    const { page, email } = await signIn(browser, invite, "Olu");
    const id = await titledPage(page, "Plan");
    await expect.poll(() => titleOf(id), { timeout: 30_000 }).toBe("Plan");
    await openScreen(page, "Members");
    await page.getByRole("region", { name: "Slack" }).getByRole("button", { name: "Connect Slack" }).click();
    await page.getByRole("link", { name: "Allow" }).click();
    await expect(page.getByRole("region", { name: "Slack" })).toContainText("Connected to", { timeout: 30_000 });
    await query("UPDATE app.slack_install SET connected_at = connected_at - interval '1 hour' WHERE workspace_id = $1 RETURNING workspace_id", [workspaceId]);

    const intoAnother = async () => {
      const menu = await openWorkspaceMenu(page);
      await menu.getByRole("menuitemradio", { name: "Side project" }).click();
      await expect(page.locator(".workspace-menu")).toHaveText("Side project");
    };
    await (await openWorkspaceMenu(page)).getByRole("menuitem", { name: "New workspace…" }).click();
    const making = page.getByRole("dialog", { name: "New workspace" });
    await making.getByLabel("Workspace name").fill("Side project");
    await making.getByRole("button", { name: "Make the workspace" }).click();
    await expect(page.locator(".workspace-menu")).toHaveText("Side project");
    await expect(sidebar(page).getByRole("link", { name: "Plan" })).toHaveCount(0);

    await query(
      `INSERT INTO app.notification (user_id, workspace_id, page_id, kind, excerpt, told_at) SELECT u.id, $1, $2, 'mention', 'Over to you', now() - interval '11 minutes' FROM auth."user" u WHERE u.email = $3 RETURNING id`,
      [workspaceId, id, email],
    );
    const sent = async () => (await (await fetch(`${SLACK_STAND_IN}/sent?to=${encodeURIComponent(email)}`)).json()) as SentToSlack[];
    await expect.poll(async () => [notificationMail(email).length, (await sent()).length], { timeout: 30_000 }).toEqual([1, 1]);
    const links = [/https?:\/\/\S*\/p\/\S+/.exec(notificationMail(email)[0]!.text)![0], /https?:[^"|>]*\/p\/[^"|>]*/.exec(JSON.stringify((await sent())[0]!.blocks))![0]];
    for (const link of links) {
      const { pathname, search, hash } = new URL(link);
      await page.goto(`${pathname}${search}${hash}`);
      await expect(page.getByLabel("Page title")).toHaveValue("Plan", { timeout: 30_000 });
      await expect(page.locator(".workspace-menu")).toHaveText("First Studio");
      await intoAnother();
    }
  });
});

test.describe("negative", () => {
  test("signed out anyway while offline, neither tab shows, keeps or later sends anything of theirs", async ({ browser }) => {
    needsAnotherLoad();
    const { first, second, id, email, userId, network } = await twoTabs(browser);
    const before = await written(userId);
    await network.off();
    await rename(second, "Never sent");
    await editor(second).click();
    await type(second, "Never sent either.");
    await signOut(first);
    await question(first).getByRole("button", { name: "Sign out anyway" }).click();
    await expect(signInScreen(first)).toBeVisible();
    await network.on();
    // Offline, a tab can't load again; back online it does, if it hadn't noticed before.
    await expect(async () => {
      if (!(await signInScreen(second).isVisible())) await second.goto(`/p/${encodeURIComponent(id)}`);
      await expect(signInScreen(second)).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 30_000 });
    await expect.poll(async () => (await query(`SELECT 1 FROM auth.session WHERE "userId" = $1`, [userId])).length, { timeout: 45_000 }).toBe(0);
    await nothingLeft(first, second, userId);

    await signInWithCode(second, email);
    await (await openSidebar(second)).getByRole("link", { name: "Plan", exact: true }).click();
    await expect(editor(second)).toHaveText("Before.", { timeout: 30_000 });
    await saved(second);
    expect(await titleOf(id)).toBe("Plan");
    expect(await written(userId)).toBe(before);
  });
});

test.describe("edge cases", () => {
  test("signed out anyway while online, the other tab is signed out too, and what it held isn't sent when the server takes changes again", async ({ browser }) => {
    needsAnotherLoad();
    const { first, second, id, userId } = await twoTabs(browser);
    const before = await written(userId);
    await hold(second);
    await rename(second, "Held back");
    await expect.poll(() => tried(second), { timeout: 15_000 }).toBeGreaterThan(0);
    await signOut(first);
    await expect(question(first)).toContainText("1 change on this device hasn't reached the server yet.", { timeout: 15_000 });
    await question(first).getByRole("button", { name: "Sign out anyway" }).click();
    await expect(signInScreen(first)).toBeVisible();
    await expect(signInScreen(second)).toBeVisible({ timeout: 10_000 });
    const triedThen = await tried(second);
    await nothingLeft(first, second, userId);
    // Nothing tried since, and nothing sent once the server takes changes.
    expect(await tried(second)).toBe(triedThen);
    await release(second);
    await second.reload();
    await expect(signInScreen(second)).toBeVisible();
    expect(await titleOf(id)).toBe("Plan");
    expect(await written(userId)).toBe(before);
  });

  test("typing in the other tab as the first signs out leaves nothing of theirs on the device", async ({ browser }) => {
    needsAnotherLoad();
    const { first, second, userId } = await twoTabs(browser);
    await editor(second).click();
    // Real keys, going on across the sign-out, until the editor is gone.
    let typing = true;
    const keys = (async () => {
      while (typing) await second.keyboard.type("on and on ", { delay: 5 }).catch(() => {});
    })();
    await (await openWorkspaceMenu(first)).getByRole("menuitem", { name: "Sign out" }).click();
    const anyway = question(first).getByRole("button", { name: "Sign out anyway" });
    await expect(signInScreen(first).or(anyway)).toBeVisible();
    if (await anyway.isVisible()) await anyway.click();
    await expect(signInScreen(first)).toBeVisible();
    await expect(signInScreen(second)).toBeVisible({ timeout: 10_000 });
    typing = false;
    await keys;
    await nothingLeft(first, second, userId);
  });
});
