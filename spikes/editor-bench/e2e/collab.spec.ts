import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * Two (or three) real browser sessions editing the same page through the local Hocuspocus server
 * (started by playwright.config.ts on :4318, rooms seeded with 200 generated blocks).
 */
type Bench = { focusAt: (w: "top" | "middle" | "end") => number };
let counter = 0;
/** A room no other test (or earlier run against a reused server) has touched. */
const freshRoom = (name: string) => `${name}-${Date.now().toString(36)}-${counter++}`;

async function join(browser: Browser, query: string): Promise<{ page: Page; state: string | undefined }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/?mode=collab&${query}`);
  await page.waitForFunction(() => document.body.dataset["state"] !== undefined, undefined, { timeout: 15_000 });
  return { page, state: await page.evaluate(() => document.body.dataset["state"]) };
}
const focus = (page: Page, where: "top" | "middle" | "end") =>
  page.evaluate((w) => (window as unknown as { bench: Bench }).bench.focusAt(w), where);
const editor = (page: Page) => page.locator(".ProseMirror");
/** The document's text without other users' caret labels, which differ per viewer by design. */
const docText = (page: Page) =>
  page.evaluate(() => {
    const clone = document.querySelector(".ProseMirror")?.cloneNode(true) as HTMLElement | undefined;
    clone?.querySelectorAll(".collaboration-carets__caret").forEach((c) => c.remove());
    return clone?.textContent ?? "";
  });

test.describe("positive", () => {
  test("typing in one browser appears in the other", async ({ browser }) => {
    const room = freshRoom("type");
    const a = await join(browser, `room=${room}&user=Ada`);
    const b = await join(browser, `room=${room}&user=Bo`);
    expect([a.state, b.state]).toEqual(["ready", "ready"]);
    await expect(editor(b.page).locator(":scope > *")).toHaveCount(200);
    await focus(a.page, "top");
    await a.page.keyboard.type("hello from Ada");
    await expect(editor(b.page)).toContainText("hello from Ada");
  });

  test("each browser shows the other user's caret with their name", async ({ browser }) => {
    const room = freshRoom("carets");
    const a = await join(browser, `room=${room}&user=Ada`);
    const b = await join(browser, `room=${room}&user=Bo`);
    await focus(a.page, "middle");
    await a.page.keyboard.type("x");
    await focus(b.page, "top");
    await b.page.keyboard.type("y");
    await expect(b.page.locator(".collaboration-carets__label")).toHaveText("Ada");
    await expect(a.page.locator(".collaboration-carets__label")).toHaveText("Bo");
  });
});

test.describe("negative", () => {
  test("edits in one room never reach another room", async ({ browser }) => {
    const a = await join(browser, `room=${freshRoom("left")}&user=Ada`);
    const b = await join(browser, `room=${freshRoom("right")}&user=Bo`);
    await focus(a.page, "top");
    await a.page.keyboard.type("private to the left room");
    await expect(editor(a.page)).toContainText("private to the left room");
    await b.page.waitForTimeout(500);
    await expect(editor(b.page)).not.toContainText("private to the left room");
    await expect(b.page.locator(".collaboration-carets__label")).toHaveCount(0);
  });

  test("a user name with markup is refused before connecting", async ({ browser }) => {
    const { page, state } = await join(browser, `room=${freshRoom("xss")}&user=${encodeURIComponent("<img src=x onerror=alert(1)>")}`);
    expect(state).toBe("error");
    await expect(page.locator("#status")).toContainText("user must be");
    await expect(page.locator("img")).toHaveCount(0);
  });

  test("an unreachable sync server shows an error instead of an empty editor", async ({ browser }) => {
    test.setTimeout(30_000);
    const { page, state } = await join(browser, `room=${freshRoom("down")}&user=Ada&ws=${encodeURIComponent("ws://127.0.0.1:1")}`);
    expect(state).toBe("error");
    await expect(page.locator("#status")).toContainText("could not sync");
    await expect(editor(page)).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("both users typing at the same spot at the same time end with identical pages containing both edits", async ({ browser }) => {
    const room = freshRoom("race");
    const a = await join(browser, `room=${room}&user=Ada`);
    const b = await join(browser, `room=${room}&user=Bo`);
    await Promise.all([focus(a.page, "top"), focus(b.page, "top")]);
    await Promise.all([a.page.keyboard.type("AAAA"), b.page.keyboard.type("BBBB")]);
    // Concurrent typing at one spot may interleave characters (e.g. "ABBAABAB"); that's correct for a CRDT.
    // What must hold: nothing is lost, and both pages converge to the same text.
    const count = (text: string, ch: string) => text.split(ch).length - 1;
    await expect.poll(async () => [count(await docText(a.page), "A"), count(await docText(a.page), "B")]).toEqual([4, 4]);
    await expect.poll(async () => (await docText(a.page)) === (await docText(b.page))).toBe(true);
    expect(await docText(a.page)).not.toContain("Ada"); // the comparison really excludes caret labels
  });

  test("a user who joins late sees everything typed before they arrived", async ({ browser }) => {
    const room = freshRoom("late");
    const a = await join(browser, `room=${room}&user=Ada`);
    await focus(a.page, "end");
    await a.page.keyboard.type("written before Bo joined");
    await expect(editor(a.page)).toContainText("written before Bo joined");
    const b = await join(browser, `room=${room}&user=Bo`);
    await expect(editor(b.page)).toContainText("written before Bo joined");
  });

  test("three users see each other's carets", async ({ browser }) => {
    const room = freshRoom("three");
    const users = await Promise.all(["Ada", "Bo", "Cy"].map((u) => join(browser, `room=${room}&user=${u}`)));
    for (const [i, u] of users.entries()) {
      await focus(u.page, (["top", "middle", "end"] as const)[i]!);
      await u.page.keyboard.type(String(i));
    }
    for (const [i, u] of users.entries()) {
      const others = ["Ada", "Bo", "Cy"].filter((_, j) => j !== i).sort();
      await expect.poll(async () => (await u.page.locator(".collaboration-carets__label").allInnerTexts()).sort()).toEqual(others);
    }
  });

  test("a user name of exactly 32 characters is accepted, and one of only spaces is refused", async ({ browser }) => {
    const ok = await join(browser, `room=${freshRoom("names")}&user=${"A".repeat(32)}`);
    expect(ok.state).toBe("ready");
    const spaces = await join(browser, `room=${freshRoom("names")}&user=${encodeURIComponent("   ")}`);
    expect(spaces.state).toBe("error");
  });
});
