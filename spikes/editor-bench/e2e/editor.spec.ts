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
