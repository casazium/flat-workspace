import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "@playwright/test";
import { E2E_DATABASE_URL, E2E_MAIL_FILE } from "./stack.ts";

const root = new URL("../../../", import.meta.url).pathname;
const env = { ...process.env, DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321" };

/**
 * A new workspace and an account invite to it, made with the server's admin command. Returns the invite's path. The
 * invite's role is member unless `role` says otherwise (an owner, for the members screen).
 */
export function newWorkspace(seed = false, name = "E2E Studio", role: "owner" | "member" = "member"): { workspaceId: string; invite: string } {
  const workspaceId = `w_e2e_${randomBytes(4).toString("hex")}`;
  const out = execFileSync("node", ["src/admin/bin.ts", "invite", workspaceId, ...name.split(" "), "--uses", "10", "--role", role], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  const link = /link:\s+(\S+)/.exec(out)?.[1];
  if (link === undefined) throw new Error(`no invite link in: ${out}`);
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

const isCode = (m: { subject: string }) => m.subject.startsWith("Your sign-in code");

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
  // step is retried until the code field shows; a second code does no harm, since the newest is the one read.
  await expect(async () => {
    await page.getByLabel("Email").fill(email, { timeout: 2_000 });
    await page.getByRole("button", { name: "Send code" }).click({ timeout: 2_000 });
    await expect(page.getByLabel("Sign-in code")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await page.getByLabel("Sign-in code").fill(await codeFor(email, before));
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
  await page.getByRole("button", { name: "Join" }).click();
  await page.getByRole("navigation", { name: "Pages" }).waitFor();
  return { context, page, email };
}

export const editor = (page: Page) => page.locator(".editor .ProseMirror");
/** Waits for "Saved": 20 s, or 45 s in WebKit, whose page loads wait longer on CI (see playwright.config.ts). */
export const saved = (page: Page) =>
  page.getByRole("status").filter({ hasText: /^Saved$/ }).waitFor({ timeout: test.info().project.name === "webkit" ? 45_000 : 20_000 });

/**
 * Marks the calling test fixme in WebKit on Linux CI only. There, a page load after another in the same browser context
 * can stall instantiating PowerSync's SQLite for good (decision 0026), and these tests depend on such a load. They still
 * run in Chromium everywhere and in WebKit off CI. Call it first in the test.
 */
export const needsAnotherLoad = () =>
  test.fixme(
    test.info().project.name === "webkit" && process.platform === "linux" && process.env.CI !== undefined && process.env.CI !== "",
    "Linux WebKit on CI stalls opening PowerSync's database on a later page load (decision 0026)",
  );

/** Creates a page and returns its path once the editor is ready. */
export async function newPage(page: Page): Promise<string> {
  await page.getByRole("button", { name: "+ New page" }).click();
  await page.waitForURL(/\/p\//);
  await editor(page).waitFor();
  await saved(page);
  return new URL(page.url()).pathname;
}

/** Types into the editor as a person would, one key at a time. */
export async function type(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text, { delay: 5 });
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
