import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "@playwright/test";
import { E2E_DATABASE_URL, E2E_MAIL_FILE } from "./stack.ts";

const root = new URL("../../../", import.meta.url).pathname;
const env = { ...process.env, NODE_ENV: "development", DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321" };

/**
 * A new workspace and an account invite to it, made with the server's admin command. Returns the invite's path. The
 * invite's role is member unless `role` says otherwise (an owner, for the members screen). The workspace is comped Team
 * unless `plan` says otherwise (M7 PR 1), so tests about other things aren't held to Free's three members and lack of
 * managed AI.
 */
export function newWorkspace(seed = false, name = "E2E Studio", role: "owner" | "member" = "member", plan: "free" | "starter" | "team" | "business" = "team"): { workspaceId: string; invite: string } {
  const workspaceId = `w_e2e_${randomBytes(4).toString("hex")}`;
  const out = execFileSync("node", ["src/admin/bin.ts", "invite", workspaceId, ...name.split(" "), "--uses", "10", "--role", role], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  const link = /link:\s+(\S+)/.exec(out)?.[1];
  if (link === undefined) throw new Error(`no invite link in: ${out}`);
  execFileSync("node", ["src/admin/bin.ts", "plan", workspaceId, plan], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  if (seed) execFileSync("node", ["src/seed/bin.ts", workspaceId], { cwd: `${root}apps/sync`, env, encoding: "utf8" });
  return { workspaceId, invite: new URL(link).pathname + new URL(link).hash };
}

/**
 * Closes every browser context a test opened, for `test.afterEach`. Tests open their own contexts (`signIn`), and one
 * left open keeps its pages syncing rows and uploading in the background, slowing every later test in the worker:
 * most of all in WebKit, whose tests run one at a time.
 */
export async function closeContexts({ browser }: { browser: Browser }): Promise<void> {
  await Promise.all(browser.contexts().map((c) => c.close()));
}

/** A new address for one person in one test. */
export const newEmail = (name: string) => `${name.toLowerCase()}-${randomBytes(4).toString("hex")}@e2e.test`;

/**
 * A browser context with its own client address. apps/server rate-limits sign-in per address, as the proxy reports it
 * in X-Real-IP; without one, every test would share a single bucket.
 */
export async function newContext(browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  const ip = `10.${randomBytes(3).join(".")}`;
  return browser.newContext({ ...options, extraHTTPHeaders: { "x-real-ip": ip } });
}

// The subject names the product ("Your Decklepad sign-in code: 12345678"; decision 0091); any name matches here.
const isCode = (m: { subject: string }) => /^Your (?:\S+ )?sign-in code: \d{8}$/.test(m.subject);

/** The newest sign-in code mailed to `email` after `after` codes had been sent to it, from the development mail file. */
export async function codeFor(email: string, after = 0, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const codes = readFileSync(E2E_MAIL_FILE, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { to: string; subject: string })
      .filter((m) => m.to === email && isCode(m))
      .map((m) => /(\d{8})$/.exec(m.subject)?.[1]);
    if (codes.length > after && codes.at(-1) !== undefined) return codes.at(-1)!;
    if (Date.now() > deadline) throw new Error(`no sign-in code for ${email}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** How many codes have been mailed to `email` so far. */
export const codesSent = (email: string): number =>
  readFileSync(E2E_MAIL_FILE, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { to: string; subject: string })
    .filter((m) => m.to === email && isCode(m)).length;

/** The emails about unread notifications sent to `email` so far (M5 PR 3), which share the file. */
export const notificationMail = (email: string): Array<{ subject: string; text: string; html: string; headers: Record<string, string> }> =>
  readFileSync(E2E_MAIL_FILE, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { to: string; subject: string; text: string; html: string; headers: Record<string, string> })
    .filter((m) => m.to === email && !isCode(m));

/** Asks for a code on the page's sign-in form and signs in with it. */
export async function signInWithCode(page: Page, email: string): Promise<void> {
  const before = codesSent(email);
  // Under load, WebKit can take the click before React has the typed address, and the form then asks for one. So the
  // step is retried until the code field shows; a second code does no harm, since the newest is the one read. A slow
  // answer can bring the code field after a try has given up, and the address field is gone by then: it's looked for first.
  const code = page.getByLabel("Sign-in code");
  await expect(async () => {
    if (!(await code.isVisible())) {
      await page.getByLabel("Email").fill(email, { timeout: 2_000 });
      await page.getByRole("button", { name: "Send code" }).click({ timeout: 2_000 });
    }
    await expect(code).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await code.fill(await codeFor(email, before));
  await page.getByRole("button", { name: "Sign in" }).click();
}

/**
 * Signs a new browser context in through the invite with a new address, as `name`. `before` runs on the new page before
 * it loads anything, to watch what it does from the start.
 */
export async function signIn(
  browser: Browser,
  invite: string,
  name: string,
  email = newEmail(name),
  before: (page: Page) => void | Promise<void> = () => {},
  /** For a device other than the desktop, such as a phone's viewport and touch screen. */
  options: BrowserContextOptions = {},
): Promise<{ context: BrowserContext; page: Page; email: string }> {
  const context = await newContext(browser, options);
  const page = await context.newPage();
  await before(page);
  await page.goto(invite);
  await signInWithCode(page, email);
  await page.getByLabel("Your name").fill(name);
  await join(page);
  // On a phone the list is a drawer, closed on a page: there it need only be attached.
  await page.getByRole("navigation", { name: "Pages" }).waitFor({ state: phone() ? "attached" : "visible" });
  return { context, page, email };
}

/**
 * Presses Join on an invite's confirm step, first agreeing to the beta terms when the account hasn't yet (decision 0107).
 * The box and the button render together, so once the button shows, the box is there if it's asked for.
 */
export async function join(page: Page): Promise<void> {
  const button = page.getByRole("button", { name: "Join" });
  await button.waitFor();
  const agree = page.getByLabel(/I agree to the/);
  if ((await agree.count()) > 0) await agree.check();
  await button.click();
}

/** Whether the test runs in WebKit, at a desktop's size or a phone's. */
export const webkit = () => test.info().project.use.browserName === "webkit";
/** Whether the test runs at a phone's size (playwright.config.ts), where the page list is a drawer. */
export const phone = () => test.info().project.name.endsWith("-phone");

/**
 * The page list, to use something in it. On a phone it's a drawer over the page, opened by its button when it's closed;
 * at a desktop's size, and on a phone where it's already open, it's simply there. Following a link or making a page
 * closes the drawer again; anything else done in it leaves it open, to be closed with `closeSidebar`.
 */
export async function openSidebar(page: Page) {
  const list = page.getByRole("navigation", { name: "Pages" });
  // By the window's own width: a desktop project's test can use a phone's (installed.spec.ts's iPhone).
  if (phone() || (page.viewportSize()?.width ?? Infinity) <= 720) {
    // The page's comments or history, or a page's Share dialog left open, are over the screen and hide the drawer's
    // button: they close first, as a person on a phone would close them.
    await closeSheet(page);
    const share = page.locator(".share-dialog");
    if ((await share.count()) > 0 && (await share.isVisible())) await share.getByRole("button", { name: "Done" }).click();
    const opener = page.getByRole("button", { name: /^Pages\b/ });
    await expect(async () => {
      if ((await list.getAttribute("class"))?.includes("open") !== true) await opener.click({ timeout: 2_000 });
      // Open, not merely visible: closed, it's off the screen, which Playwright still counts as visible.
      await expect(list).toHaveClass(/\bopen\b/, { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    // And in its place: it slides in for 0.2 s. On a slow machine Playwright can take a button for still before the slide
    // is drawn, press it, and let go once it has moved away, which is no click.
    await list.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)));
  }
  return list;
}

/** Closes the phone's drawer if it's open, as Escape does; nothing at a desktop's size. */
export async function closeSidebar(page: Page): Promise<void> {
  if (!phone()) return;
  const list = page.getByRole("navigation", { name: "Pages" });
  if ((await list.getAttribute("class"))?.includes("open") === true) await page.getByRole("button", { name: "Close the page list" }).click();
  await expect(list).not.toHaveClass(/\bopen\b/);
}

/**
 * Brings the page's comments into reach with the header's Comments button, which keeps the page's selection for the
 * panel's Comment to read. On a phone they're a sheet over the page (M1b PR 5); on a computer they're beside the text,
 * and may be there already (decision 0131).
 */
export async function openComments(page: Page) {
  const sheet = page.locator("#page-sheet");
  const panel = page.getByRole("complementary", { name: "Comments" });
  await expect(async () => {
    // Looked at again each time: it opens by itself on a page with open threads, and a press then would close it.
    if (!(await sheet.isVisible())) await page.getByRole("button", { name: /^Comments/ }).click({ timeout: 2_000 });
    await expect(panel).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  return panel;
}

/** Closes the phone's comments or history sheet if it's open, as Escape on it does, to reach the page under it. */
async function closeSheet(page: Page): Promise<void> {
  const sheet = page.locator("#page-sheet");
  if ((await sheet.count()) === 0 || !(await sheet.isVisible())) return;
  await sheet.press("Escape");
  await expect(sheet).toBeHidden();
}

/** Closes the phone's comment sheet if it's open, to reach the page under it; nothing at a desktop's size. */
export async function closeComments(page: Page): Promise<void> {
  if (phone()) await closeSheet(page);
}

export const editor = (page: Page) => page.locator(".editor .ProseMirror");
/** Waits for "Saved": 20 s, or 45 s in WebKit, whose page loads wait longer on CI (see playwright.config.ts). */
export const saved = (page: Page) =>
  page.getByRole("status").filter({ hasText: /^Saved$/ }).waitFor({ timeout: webkit() ? 45_000 : 20_000 });

/**
 * Marks the calling test fixme in WebKit on Linux CI only. There, a page load after another in the same browser context
 * can stall instantiating PowerSync's SQLite for good (decision 0026), and these tests depend on such a load. They still
 * run in Chromium everywhere and in WebKit off CI. Call it first in the test.
 */
export const needsAnotherLoad = () =>
  test.fixme(
    webkit() && process.platform === "linux" && process.env.CI !== undefined && process.env.CI !== "",
    "Linux WebKit on CI stalls opening PowerSync's database on a later page load (decision 0026)",
  );

/**
 * Waits for the page or database just made to be the one open: its title takes the keyboard, once (decision 0124). Its
 * address alone doesn't say so, since the workspace may only then have opened the page open last.
 */
export async function madePage(page: Page): Promise<void> {
  await page.waitForURL(/\/p\//);
  await expect(page.getByLabel("Page title")).toBeFocused({ timeout: 30_000 });
}

/** Creates a page and returns its path once the editor is ready. */
export async function newPage(page: Page): Promise<string> {
  await (await openSidebar(page)).getByRole("button", { name: "New", exact: true }).click();
  await item(page, "New page").click();
  await madePage(page);
  await editor(page).waitFor();
  await saved(page);
  return new URL(page.url()).pathname;
}

/** Types into the editor as a person would, one key at a time. */
export async function type(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text, { delay: 5 });
}

/**
 * Puts the caret right after `words`, which start a paragraph, by a click there. Not with Home and the arrows: Home only
 * scrolls in WebKit on a Mac, and a key within 20 ms of the click that focuses the editor can be undone by its
 * check on the caret, so what's typed next would land elsewhere. The caret is looked at once that check is over.
 */
export async function caretAfter(page: Page, words: string): Promise<void> {
  const paragraph = editor(page).locator("p").filter({ hasText: new RegExp(`^${words}`) });
  await expect(async () => {
    const position = await paragraph.evaluate((p, length) => {
      const range = document.createRange();
      range.setStart(p.firstChild!, 0);
      range.setEnd(p.firstChild!, length);
      const [box, own] = [range.getBoundingClientRect(), p.getBoundingClientRect()];
      return { x: box.right - own.left, y: box.top + box.height / 2 - own.top };
    }, words.length);
    await paragraph.click({ position });
    await page.waitForTimeout(100);
    const before = await paragraph.evaluate((p) => {
      const at = getSelection();
      return at !== null && at.isCollapsed && at.anchorNode === p.firstChild ? p.textContent!.slice(0, at.anchorOffset) : null;
    });
    expect(before).toBe(words);
  }).toPass({ timeout: 15_000 });
}

/**
 * A switch for one browser's network that also cuts its sync socket: Playwright's offline mode blocks new requests but
 * leaves an open WebSocket working. Install before the page loads (signIn's `before`), or load it again after: the
 * app opens one sync socket per tab as it loads, and a socket opened before the switch can't be cut. Requests made
 * over HTTP, such as row uploads, are cut whenever it's installed.
 */
export async function networkSwitch(context: BrowserContext): Promise<{ off: () => Promise<void>; on: () => Promise<void> }> {
  let offline = false;
  const open = new Set<{ close: () => Promise<void> }>();
  await context.routeWebSocket(/\/sync/, (ws) => {
    if (offline) return void ws.close();
    const server = ws.connectToServer();
    const pair = {
      close: async () => {
        await ws.close().catch(() => {});
        await server.close().catch(() => {});
      },
    };
    open.add(pair);
    ws.onClose(() => open.delete(pair));
  });
  return {
    off: async () => {
      offline = true;
      await context.setOffline(true);
      await Promise.all([...open].map((p) => p.close()));
    },
    on: async () => {
      offline = false;
      await context.setOffline(false);
    },
  };
}

/** A sync message's type: it follows the document's name, a length-prefixed string. Presence (awareness) is type 1. */
export function messageType(message: Uint8Array): number | null {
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

/**
 * The presence messages a page receives on its sync socket, as text: the server writes each person's user id into
 * their state, so a message names everyone whose presence it carries. Install before the page opens.
 */
export function presenceFrames(page: Page): string[] {
  const frames: string[] = [];
  page.on("websocket", (ws) => {
    if (!new URL(ws.url()).pathname.startsWith("/sync")) return;
    ws.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string" && messageType(payload) === 1) frames.push(Buffer.from(payload).toString("utf8"));
    });
  });
  return frames;
}

/** An item of the menu that's open. */
const item = (page: Page, name: string) => page.getByRole("menu").getByRole("menuitem", { name, exact: true });
/** Makes a page or database, or starts one from a template, with the sidebar's New menu, or the one beside Private. */
export async function startNew(page: Page, name: "New page" | "New database" | "From a template" | "New private page" | "New private database"): Promise<void> {
  await (await openSidebar(page)).getByRole("button", { name: name.startsWith("New private") ? "New in Private" : "New", exact: true }).click();
  await item(page, name).click();
}
/** The button of the menu over an open page's title. */
export const pageActions = (page: Page) => page.getByRole("button", { name: "Page actions" });
/** Does something to the open page with that menu. */
export async function pageAction(page: Page, name: "History" | "Close history" | "Move" | "Move to trash"): Promise<void> {
  await pageActions(page).click();
  await item(page, name).click();
}
/** Expects the open page's menu to offer exactly these; none: that there's no menu. */
export async function expectPageActions(page: Page, names: string[]): Promise<void> {
  if (names.length === 0) return expect(pageActions(page)).toHaveCount(0);
  await expect(async () => {
    await pageActions(page).click({ timeout: 2_000 });
    const offered = await page.getByRole("menuitem").allTextContents();
    await page.keyboard.press("Escape");
    expect(offered).toEqual(names);
  }).toPass({ timeout: 30_000 });
}
/** The workspace's menu, open: Settings, Invite people, the account's workspaces, New workspace…, Sign out. */
export async function openWorkspaceMenu(page: Page) {
  await (await openSidebar(page)).locator(".workspace-menu").click();
  return page.getByRole("menu");
}
export async function signOut(page: Page): Promise<void> {
  await (await openWorkspaceMenu(page)).getByRole("menuitem", { name: "Sign out" }).click();
}
/** Opens Settings, on General, and returns its list of screens. */
export async function openSettings(page: Page) {
  await (await openSidebar(page)).getByRole("link", { name: "Settings", exact: true }).click();
  const list = page.getByRole("navigation", { name: "Settings" });
  await expect(list).toBeVisible();
  return list;
}
/** Opens one of Settings' screens from that list. */
export async function openScreen(page: Page, name: "Members" | "Billing" | "AI" | "Shared links" | "Import" | "Export" | "This device" | "Connected AI tools"): Promise<void> {
  await (await openSettings(page)).getByRole("link", { name, exact: true }).click();
}
