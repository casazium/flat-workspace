import { expect, test, type Locator } from "@playwright/test";
import { closeContexts, newContext, newWorkspace, phone, signIn } from "./helpers.ts";
import { titledPage } from "./sharing.ts";

/** The visual foundation as drawn (decision 0126): the product's name, one main button, sizes a finger can press, focus. */
test.afterEach(closeContexts);

const style = (el: Locator, name: string) => el.evaluate((e, n) => getComputedStyle(e).getPropertyValue(n), name);
const height = async (el: Locator) => (await el.boundingBox())!.height;
/** A color the page names, as the browser writes it. */
const named = (el: Locator, name: string) =>
  el.evaluate((e, n) => {
    const probe = e.ownerDocument.createElement("i");
    probe.style.color = `var(--${n})`;
    e.ownerDocument.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);

test.describe("positive", () => {
  test("signing in says which product it is, with one filled button and links in the app's green", async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await page.goto("/");
    await expect(page.getByText("Decklepad", { exact: true })).toBeVisible();
    const send = page.getByRole("button", { name: "Send code" });
    expect(await style(send, "background-color")).toBe(await named(send, "accent"));
    expect(await height(send)).toBeGreaterThanOrEqual(44);
    const terms = page.getByRole("link", { name: "Beta terms" });
    expect(await style(terms, "color")).toBe(await named(terms, "accent"));
  });

  test("a dialog has one filled button, controls are the same height, and big enough for a finger on a phone", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Notes");
    await page.getByRole("button", { name: "Move", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /^Move/ });
    const move = dialog.getByRole("button", { name: "Move", exact: true });
    await expect(dialog.locator("button.primary")).toHaveCount(1);
    expect(await style(move, "background-color")).toBe(await named(move, "accent"));
    const least = phone() ? 44 : 32;
    expect(await height(move)).toBe(least);
    // Safari's own dropdown keeps its own height, so ours is drawn, with an arrow.
    const choice = dialog.getByRole("combobox");
    expect(await height(choice)).toBe(least);
    expect(await style(choice, "appearance")).toBe("none");
    expect(await style(choice, "background-image")).toContain("linear-gradient");
  });
});

test.describe("positive, fields", () => {
  test("a link's address on the selection toolbar is big enough for a phone not to zoom in, and its buttons are one height", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await titledPage(page, "Notes");
    await page.locator(".ProseMirror").click();
    await page.keyboard.type("Words");
    await page.keyboard.press("Shift+ArrowLeft");
    const toolbar = page.locator(".selection-toolbar");
    await expect(toolbar).toBeVisible();
    const heights = await toolbar.getByRole("button").evaluateAll((all) => [...new Set(all.map((b) => b.getBoundingClientRect().height))]);
    expect(heights).toEqual([phone() ? 44 : 32]);
    await toolbar.getByRole("button", { name: /link/i }).click();
    expect(await style(toolbar.getByRole("textbox"), "font-size")).toBe(phone() ? "16px" : "14px");
  });
});

test.describe("negative", () => {
  test("a field that can't be used looks it, and a radio button on a narrow page keeps its own size", async ({ browser }) => {
    const page = await (await newContext(browser)).newPage();
    await page.goto("/");
    const email = page.getByLabel("Email");
    await expect(email).toBeVisible();
    // Beside the page's own field, as the page for connecting an app has them.
    await email.evaluate((e) => e.closest("form")!.insertAdjacentHTML("beforeend", '<input type="radio" id="r" disabled><select id="s" disabled><option>A</option></select>'));
    expect((await page.locator("#r").boundingBox())!.width).toBeLessThan(30);
    expect(await style(page.locator("#s"), "opacity")).toBe("0.5");
    // The browser dims these itself; twice would leave next to nothing.
    expect(await style(page.locator("#r"), "opacity")).toBe("1");
    expect(await style(email, "opacity")).toBe("1");
  });

  test("opening the way to deleting an account isn't a filled red button; the last step is", async ({ browser }) => {
    const { page } = await signIn(browser, newWorkspace().invite, "Ada");
    await page.goto("/device");
    const start = page.getByRole("button", { name: "Delete your account…" });
    expect(await style(start, "background-color")).toBe(await named(start, "paper"));
    expect(await style(start, "color")).toBe(await named(start, "warn"));
    await start.click();
    const last = page.getByRole("button", { name: "Delete your account", exact: true });
    await expect(last).toBeEnabled();
    expect(await style(last, "background-color")).toBe(await named(last, "warn"));
  });
});

test.describe("edge cases", () => {
  test("in dark, the filled button's words are dark on light green, and the keyboard's place is ringed", async ({ browser }) => {
    const page = await (await newContext(browser, { colorScheme: "dark" })).newPage();
    await page.goto("/");
    const send = page.getByRole("button", { name: "Send code" });
    expect(await style(send, "background-color")).toBe("rgb(79, 195, 154)");
    expect(await style(send, "color")).toBe("rgb(20, 24, 29)");
    const email = page.getByLabel("Email");
    await email.focus();
    expect(await style(email, "outline-style")).toBe("solid");
    expect(await style(email, "outline-width")).toBe("2px");
    expect(await style(email, "outline-color")).toBe("rgb(79, 195, 154)");
    // A phone's browser zooms in on a field with smaller text.
    expect(await style(email, "font-size")).toBe("16px");
  });
});
