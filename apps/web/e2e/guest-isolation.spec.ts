import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import * as Y from "yjs";
import { closeContexts, editor, needsAnotherLoad, openSidebar, presenceFrames, saved, signIn, type } from "./helpers.ts";
import { inviteFrom, ownerAndGuest, query, shareWith, shareWithGus, sidebar, titledPage, visit } from "./sharing.ts";

/**
 * What a guest can reach (M2 PR 14b): only the pages shared with them, by any route. The checks go around the app, as
 * someone holding the guest's session could: apps/sync with the guest's own sync token, PowerSync's stream with their
 * PowerSync token, and apps/server's upload. A shared page through the same routes shows each check can see a page.
 */

test.afterEach(closeContexts);

const ORIGIN = "http://localhost:4321";
const SECRET_TEXT = "Salaries for next year.";

/**
 * Olu, an owner, with "Plan" shared with Gus, a guest, at `level`, and "Secret", shared with nobody. Gina, another guest,
 * is in the workspace too, with nothing shared.
 */
async function workspace(browser: Parameters<typeof signIn>[0], level: "view" | "edit" = "view") {
  const { workspaceId, owner, gus, planId } = await ownerAndGuest(browser);
  await editor(owner.page).click();
  await type(owner.page, "The plan.");
  await saved(owner.page);
  const secretId = await titledPage(owner.page, "Secret");
  await editor(owner.page).click();
  await type(owner.page, SECRET_TEXT);
  await saved(owner.page);
  const gina = await signIn(browser, await inviteFrom(owner.page, "guest"), "Gina");
  await visit(owner.page, `/p/${planId}`);
  const dialog = await shareWithGus(owner.page, level);
  await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toBeVisible({ timeout: 30_000 });
  const [olu, ginaId] = await Promise.all([userId(owner.context), userId(gina.context)]);
  return { workspaceId, owner, gus, gina, planId, secretId, dialog, oluId: olu, ginaId };
}

const userId = async (context: BrowserContext) => ((await (await context.request.get(`${ORIGIN}/api/account`)).json()) as { user: { id: string } }).user.id;

/** A sync token for the person signed in to `context`, as their app gets one. */
async function syncToken(context: BrowserContext, workspaceId: string): Promise<string> {
  const res = await context.request.post(`${ORIGIN}/api/session/token`, { headers: { "x-workspace-id": workspaceId } });
  expect(res.status()).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

/** Opens `pageId` on apps/sync with `token`, outside the app: what the server sends, or why it closed. */
async function openOnSync(token: string, pageId: string): Promise<{ synced: boolean; closed: string | null; text: string }> {
  const doc = new Y.Doc();
  const socket = new HocuspocusProviderWebsocket({ url: `ws://localhost:4321/sync`, maxAttempts: 1 });
  let provider: HocuspocusProvider | undefined;
  const result = await new Promise<{ synced: boolean; closed: string | null }>((resolve) => {
    const timer = setTimeout(() => resolve({ synced: false, closed: "timeout" }), 15_000);
    const done = (r: { synced: boolean; closed: string | null }) => {
      clearTimeout(timer);
      resolve(r);
    };
    provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: pageId,
      document: doc,
      token,
      onSynced: () => done({ synced: true, closed: null }),
      onAuthenticationFailed: ({ reason }) => done({ synced: false, closed: `denied: ${reason}` }),
      onClose: ({ event }) => done({ synced: false, closed: `closed ${event.code}` }),
    });
    provider.attach();
  });
  provider?.destroy();
  socket.destroy();
  // The page body is the "body" fragment (packages/editor's BODY).
  return { ...result, text: doc.getXmlFragment("body").toString() };
}

/** Everything PowerSync sends the person signed in to `context` up to their first complete checkpoint. */
async function powerSyncDownload(context: BrowserContext): Promise<string> {
  const res = await context.request.post(`${ORIGIN}/api/powersync/token`);
  expect(res.status()).toBe(200);
  const { token } = (await res.json()) as { token: string };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 30_000);
  const response = await fetch(`${ORIGIN}/powersync/sync/stream`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: abort.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let all = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the stream ended before its first checkpoint was complete");
      all += decoder.decode(value, { stream: true });
      if (all.includes('"checkpoint_complete"')) return all;
    }
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

let opN = 0;
/** Sends one write through apps/server's upload as the person signed in to `context`, as their app's queue would. */
async function upload(context: BrowserContext, op: Record<string, unknown>): Promise<{ status: number; body: string }> {
  const res = await context.request.post(`${ORIGIN}/api/sync/upload`, {
    data: { installId: "e2e-probe", ops: [{ table: "page", metadata: JSON.stringify({ opId: `probe${++opN}`, createdAt: Date.now() }), ...op }] },
  });
  return { status: res.status(), body: await res.text() };
}

/** The names of this page's local page copies (IndexedDB databases) for `pageId`. */
const copiesOf = (page: Page, pageId: string) =>
  page.evaluate(async (id) => (await indexedDB.databases()).map((d) => d.name ?? "").filter((n) => n.startsWith("fw1:") && n.endsWith(`:${encodeURIComponent(id)}`)), pageId);

test.describe("positive", () => {
  test("the same routes give a guest the page shared with them, so each check can see a page", async ({ browser }) => {
    const { workspaceId, gus, planId, oluId } = await workspace(browser);
    const opened = await openOnSync(await syncToken(gus.context, workspaceId), planId);
    expect(opened).toMatchObject({ synced: true, closed: null });
    expect(opened.text).toContain("The plan.");
    const download = await powerSyncDownload(gus.context);
    expect(download).toContain(planId);
    expect(download).toContain(oluId);
  });
});

test.describe("negative", () => {
  test("a guest can't read an unshared page by its id through apps/sync, PowerSync or the API", async ({ browser }) => {
    const { workspaceId, gus, secretId } = await workspace(browser, "edit");
    const opened = await openOnSync(await syncToken(gus.context, workspaceId), secretId);
    expect(opened.synced).toBe(false);
    expect(opened.closed).not.toBe("timeout");
    expect(opened.text).not.toContain(SECRET_TEXT);
    const download = await powerSyncDownload(gus.context);
    expect(download).not.toContain(secretId);
    expect(download).not.toContain("Secret");
    // The API has no route that reads a page; a write naming it is refused without saying anything about it.
    expect((await gus.context.request.get(`${ORIGIN}/api/pages/${secretId}`)).status()).toBe(404);
    const renamed = await upload(gus.context, { op: "PATCH", id: secretId, data: { title: "Mine now" } });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatch(/"status":"rejected:/);
    expect(renamed.body).not.toContain("Secret");
    expect(renamed.body).not.toContain(SECRET_TEXT);
    expect(await query("SELECT title FROM app.page WHERE id = $1", [secretId])).toEqual([{ title: "Secret" }]);
    // In the app, the page's address shows nothing of it.
    await visit(gus.page, `/p/${encodeURIComponent(secretId)}`);
    await expect(editor(gus.page)).toHaveCount(0);
    await expect(gus.page.getByText(SECRET_TEXT)).toHaveCount(0);
  });

  test("a guest gets no other guest, and the other guest gets nothing of the workspace", async ({ browser }) => {
    const { gus, gina, ginaId, oluId, planId } = await workspace(browser);
    const gusSees = await powerSyncDownload(gus.context);
    expect(gusSees).toContain(oluId);
    expect(gusSees).not.toContain(ginaId);
    expect(gusSees).not.toContain("Gina");
    const ginaSees = await powerSyncDownload(gina.context);
    expect(ginaSees).not.toContain(planId);
    // No page at all: only the inbox, with nothing in it (M5 PR 2), and Settings, for her own device (M1b PR 1).
    await expect(sidebar(gina.page).getByRole("link")).toHaveText(["Inbox", "Trash", "Settings"]);
  });

  test("a guest can't make a top-level page, in the app or through the API", async ({ browser }) => {
    const { workspaceId, gus } = await workspace(browser, "edit");
    await expect(sidebar(gus.page).getByRole("button", { name: "New", exact: true })).toHaveCount(0);
    const id = `p_probe_${Date.now()}`;
    const made = await upload(gus.context, { op: "PUT", id, data: { workspace_id: workspaceId, sort_key: "a", title: "Mine" } });
    expect(made.status).toBe(200);
    expect(made.body).toContain('"status":"rejected:forbidden"');
    expect(made.body).toContain("guests can't make top-level pages");
    expect(await query("SELECT 1 FROM app.page WHERE id = $1", [id])).toEqual([]);
  });
});

test.describe("edge cases", () => {
  test("two guests on the same shared page never get each other's presence, though both get the owner's", async ({ browser }) => {
    let gusFrames: string[] = [];
    const { owner, gus, planId } = await ownerAndGuest(browser, (p) => {
      gusFrames = presenceFrames(p);
    });
    let ginaFrames: string[] = [];
    const gina = await signIn(browser, await inviteFrom(owner.page, "guest"), "Gina", undefined, (p) => {
      ginaFrames = presenceFrames(p);
    });
    await visit(owner.page, `/p/${planId}`);
    await shareWith(owner.page, "Gus", "edit");
    const dialog = await shareWith(owner.page, "Gina", "edit");
    await dialog.getByRole("button", { name: "Done" }).click();
    const [oluId, gusId, ginaId] = await Promise.all([userId(owner.context), userId(gus.context), userId(gina.context)]);
    for (const guest of [gus, gina]) await visit(guest.page, `/p/${planId}`);
    // Each types, which sends their presence with the change, in turn: Gina's text reaching Gus shows her presence,
    // sent first on the same socket, has been through the server; the owner's later presence then reaches them both.
    await editor(gina.page).click();
    await type(gina.page, " from Gina");
    await expect(editor(gus.page)).toContainText("from Gina", { timeout: 30_000 });
    await editor(gus.page).click();
    await type(gus.page, " from Gus");
    await expect(editor(gina.page)).toContainText("from Gus", { timeout: 30_000 });
    const ownerSeen = gusFrames.filter((f) => f.includes(oluId)).length;
    await editor(owner.page).click();
    await type(owner.page, " from Olu");
    await expect.poll(() => gusFrames.filter((f) => f.includes(oluId)).length, { timeout: 30_000 }).toBeGreaterThan(ownerSeen);
    await expect.poll(() => ginaFrames.some((f) => f.includes(oluId)), { timeout: 30_000 }).toBe(true);
    expect(gusFrames.some((f) => f.includes(ginaId))).toBe(false);
    expect(ginaFrames.some((f) => f.includes(gusId))).toBe(false);
  });

  test("stopping a share closes the guest's open page and leaves no copy of it on their device", async ({ browser }) => {
    const { gus, planId, dialog } = await workspace(browser);
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click();
    await expect(editor(gus.page)).toContainText("The plan.", { timeout: 30_000 });
    await expect.poll(() => copiesOf(gus.page, planId), { timeout: 30_000 }).toHaveLength(1);
    await dialog.getByRole("button", { name: "Stop sharing with Gus" }).click();
    await expect(sidebar(gus.page).getByRole("link", { name: "Plan" })).toHaveCount(0, { timeout: 30_000 });
    await expect(editor(gus.page)).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => copiesOf(gus.page, planId), { timeout: 30_000 }).toEqual([]);
  });

  test("a share stopped while the guest's app is closed leaves no copy once they open it again", async ({ browser }) => {
    needsAnotherLoad();
    const { gus, planId, dialog } = await workspace(browser);
    await (await openSidebar(gus.page)).getByRole("link", { name: "Plan" }).click();
    await expect(editor(gus.page)).toContainText("The plan.", { timeout: 30_000 });
    await expect.poll(() => copiesOf(gus.page, planId), { timeout: 30_000 }).toHaveLength(1);
    await gus.page.close();
    await dialog.getByRole("button", { name: "Stop sharing with Gus" }).click();
    await expect.poll(() => query("SELECT 1 FROM app.page_share WHERE page_id = $1", [planId]), { timeout: 30_000 }).toEqual([]);
    const again = await gus.context.newPage();
    await again.goto("/");
    await sidebar(again).waitFor();
    await expect(sidebar(again).getByRole("link", { name: "Plan" })).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => copiesOf(again, planId), { timeout: 30_000 }).toEqual([]);
  });
});
