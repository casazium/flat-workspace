import { expect, test, type Page } from "@playwright/test";

type Bench = {
  metrics: { mode: string; blocks: number; firstPaintMs: number; interactiveMs: number };
  latency: number[];
  focusAt: (w: "top" | "middle" | "end") => number;
};

const open = async (page: Page, query: string) => {
  await page.goto(`/?${query}`);
  await page.waitForFunction(() => document.body.dataset["state"] !== undefined);
  return page.evaluate(() => document.body.dataset["state"]);
};
const bench = (page: Page) => page.evaluate(() => (window as unknown as { bench: Bench }).bench.metrics);
const pasteHtml = (page: Page, html: string) =>
  page.evaluate((h) => {
    (window as unknown as { bench: Bench }).bench.focusAt("top");
    const data = new DataTransfer();
    data.setData("text/html", h);
    document.querySelector(".ProseMirror")?.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  }, html);

test.describe("positive", () => {
  test("TipTap renders the whole 5,000-block page from the stored Yjs body", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=5000")).toBe("ready");
    await expect(page.locator(".ProseMirror > *")).toHaveCount(5000);
    await expect(page.locator(".ProseMirror")).toHaveAttribute("contenteditable", "true");
    const m = await bench(page);
    expect(m.mode).toBe("tiptap");
    expect(m.firstPaintMs).toBe(m.interactiveMs);
  });

  test("cached mode paints first, then hands over to the editor", async ({ page }) => {
    expect(await open(page, "mode=cached&blocks=5000")).toBe("ready");
    await expect(page.locator(".cached")).toHaveCount(0);
    await expect(page.locator(".ProseMirror > *")).toHaveCount(5000);
    const m = await bench(page);
    expect(m.firstPaintMs).toBeLessThan(m.interactiveMs);
  });

  test("real typing at the middle of the page reaches the editor and is measured", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=1000")).toBe("ready");
    await page.evaluate(() => (window as unknown as { bench: Bench }).bench.focusAt("middle"));
    await page.keyboard.type("hello", { delay: 30 });
    await expect(page.locator(".ProseMirror")).toContainText("hello");
    await expect.poll(() => page.evaluate(() => (window as unknown as { bench: Bench }).bench.latency.length)).toBe(5);
  });

  test("pasting a safe link keeps it as a link", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=20")).toBe("ready");
    await pasteHtml(page, '<a href="https://example.com/ok">good</a>');
    await expect(page.locator('.ProseMirror a[href="https://example.com/ok"]')).toHaveText("good");
  });
});

test.describe("negative", () => {
  test("an unknown mode shows an error instead of an editor", async ({ page }) => {
    expect(await open(page, "mode=lexical")).toBe("error");
    await expect(page.locator("#status")).toContainText("unknown mode");
    await expect(page.locator(".ProseMirror")).toHaveCount(0);
  });

  test("an impossible page size shows an error instead of an editor", async ({ page }) => {
    expect(await open(page, "blocks=0")).toBe("error");
    await expect(page.locator("#status")).toContainText("blocks must be");
  });

  test("pasting a javascript: or data: link keeps the text but not the link", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=20")).toBe("ready");
    await pasteHtml(page, '<a href="javascript:alert(1)">bad</a> <a href="data:text/html,x">worse</a>');
    await expect(page.locator(".ProseMirror")).toContainText("bad");
    await expect(page.locator(".ProseMirror")).toContainText("worse");
    await expect(page.locator('.ProseMirror a[href^="javascript:"], .ProseMirror a[href^="data:"]')).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a one-block page loads and accepts typing", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=1")).toBe("ready");
    await expect(page.locator(".ProseMirror > *")).toHaveCount(1);
    await page.evaluate(() => (window as unknown as { bench: Bench }).bench.focusAt("top"));
    await page.keyboard.type("!");
    await expect(page.locator(".ProseMirror")).toContainText("!");
  });

  test("typing at the very end of the 5,000-block page lands there", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=5000")).toBe("ready");
    await page.evaluate(() => (window as unknown as { bench: Bench }).bench.focusAt("end"));
    await page.keyboard.type("THE-END");
    const lastParagraphs = page.locator(".ProseMirror > p");
    await expect(lastParagraphs.last()).toContainText("THE-END");
  });

  test("200 keystrokes typed with no delay all arrive, in order", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=200")).toBe("ready");
    await page.evaluate(() => (window as unknown as { bench: Bench }).bench.focusAt("top"));
    const burst = "0123456789".repeat(20);
    await page.keyboard.type(burst);
    await expect(page.locator(".ProseMirror")).toContainText(burst);
  });

  test("emoji and right-to-left text type correctly", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=5")).toBe("ready");
    await page.evaluate(() => (window as unknown as { bench: Bench }).bench.focusAt("top"));
    await page.keyboard.insertText("שלום 👋🏽");
    await expect(page.locator(".ProseMirror")).toContainText("שלום 👋🏽");
  });

  test("pasting a link with surrounding whitespace in its href drops the link but keeps the text", async ({ page }) => {
    expect(await open(page, "mode=tiptap&blocks=5")).toBe("ready");
    await pasteHtml(page, '<a href=" javascript:alert(1)">spaced</a> <a href=" https://e.com ">padded</a>');
    await expect(page.locator(".ProseMirror")).toContainText("spaced");
    // The generated page has its own links, so check only the pasted text. A padded but otherwise safe
    // URL is dropped too: isSafeUrl refuses surrounding whitespace rather than guessing.
    await expect(page.locator(".ProseMirror a", { hasText: "spaced" })).toHaveCount(0);
    await expect(page.locator(".ProseMirror a", { hasText: "padded" })).toHaveCount(0);
    await expect(page.locator('.ProseMirror a[href*="javascript"]')).toHaveCount(0);
  });

  test("partial mode wakes dormant blocks as they scroll into view, and typing at the end lands in real content", async ({ page }) => {
    expect(await open(page, "mode=partial&blocks=1000")).toBe("ready");
    const dormant = () => page.locator(".ProseMirror > .dormant").count();
    const before = await dormant();
    expect(before).toBeGreaterThan(700);
    // Scroll halfway down: the block at the centre of the screen must render in full, not as dormant text.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 2));
    await expect
      .poll(() =>
        page.evaluate(() => {
          const hit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
          const block = hit?.closest(".ProseMirror > *");
          return block === null || block === undefined ? "none" : block.classList.contains("dormant") ? "dormant" : "awake";
        }),
      )
      .toBe("awake");
    expect(await dormant()).toBeLessThan(before);
    await page.evaluate(() => (window as unknown as { bench: Bench }).bench.focusAt("end"));
    await page.keyboard.type("THE-END");
    await expect(page.locator(".ProseMirror > p").last()).toContainText("THE-END");
  });

  test("content-visibility mode renders the same page", async ({ page }) => {
    expect(await open(page, "mode=cached&blocks=500&cv=1")).toBe("ready");
    await expect(page.locator(".ProseMirror > *")).toHaveCount(500);
    await expect(page.locator("#root")).toHaveClass(/cv/);
  });
});
