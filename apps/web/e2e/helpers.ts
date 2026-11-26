import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { E2E_DATABASE_URL } from "./stack.ts";

const root = new URL("../../../", import.meta.url).pathname;
const env = { ...process.env, DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321" };

/** A new workspace and an invite to it, made with the server's admin command. Returns the invite's path. */
export function newWorkspace(seed = false): { workspaceId: string; invite: string } {
  const workspaceId = `w_e2e_${randomBytes(4).toString("hex")}`;
  const out = execFileSync("node", ["src/admin/bin.ts", "invite", workspaceId, "E2E", "Studio", "--uses", "10"], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  const link = /link:\s+(\S+)/.exec(out)?.[1];
  if (link === undefined) throw new Error(`no invite link in: ${out}`);
  if (seed) execFileSync("node", ["src/seed/bin.ts", workspaceId], { cwd: `${root}apps/sync`, env: { ...env, SEED_SYNC_URL: "ws://127.0.0.1:4322" }, encoding: "utf8" });
  return { workspaceId, invite: new URL(link).pathname + new URL(link).hash };
}

/** Signs a new browser context in through the invite, as `name`. */
export async function signIn(browser: Browser, invite: string, name: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(invite);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join" }).click();
  await page.getByRole("navigation", { name: "Pages" }).waitFor();
  return { context, page };
}

export const editor = (page: Page) => page.locator(".editor .ProseMirror");
export const saved = (page: Page) => page.getByRole("status").filter({ hasText: /^Saved$/ }).waitFor({ timeout: 20_000 });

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
 * leaves an open WebSocket working. Install before the page opens.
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
