import { expect, test, type Page } from "@playwright/test";
import { writeZip } from "@workspace/import/testing/zip";
import { closeContexts, editor, openScreen, openSidebar, saved } from "./helpers.ts";
import { ownerAndGuest, query, shareWithGus } from "./sharing.ts";

/**
 * Cutting, copying and pasting images and files with the browser's own clipboard (decision 0160), on the whole stack: the
 * page service takes what was pasted, and the page has a copy of the file that everyone who opens it can see.
 */
test.afterEach(closeContexts);

const PIXEL = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
const text = (s: string) => new TextEncoder().encode(s);
const image = (page: Page) => editor(page).locator('[data-type="image"]');
const file = (page: Page) => editor(page).locator('[data-type="file"]');
const pixel = (page: Page) => image(page).locator("img").evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth);
const namesOf = (page: Page) => editor(page).locator("[data-attachment]").evaluateAll((all) => all.map((e) => (e as HTMLElement).dataset["attachment"]!));
const filesOn = async (pageId: string) => (await query<{ id: string }>("SELECT id FROM app.attachment WHERE page_id = $1", [pageId])).map((r) => r.id).sort();

/** A page called Source, holding an image and a file, made by an import. */
async function withSource(page: Page, workspaceId: string): Promise<string> {
  await openScreen(page, "Import");
  await page.getByRole("heading", { name: "Import", exact: true }).waitFor();
  const buffer = Buffer.from(
    writeZip([
      { name: "Source.md", data: text("# Source\n\nsource words\n\n![logo](logo.png)\n\n[brief](brief.txt)\n\nThe end.\n") },
      { name: "brief.txt", data: text("the brief") },
      { name: "logo.png", data: PIXEL },
      { name: "Other.md", data: text("# Other\n\nMore.") },
    ]),
  );
  await page.getByTestId("import-files").setInputFiles({ name: "team.zip", mimeType: "application/zip", buffer });
  await page.getByRole("button", { name: "Upload and read" }).click();
  await expect(page.getByTestId("import-progress")).toHaveText(/^Read\./, { timeout: 60_000 });
  await page.getByRole("button", { name: "Start the import" }).click();
  await expect(page.getByTestId("import-made")).toBeVisible({ timeout: 60_000 });
  await open(page, "Source", "source words");
  await expect.poll(() => pixel(page), { timeout: 30_000 }).toBe(1);
  return (await query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND title = 'Source'", [workspaceId]))[0]!.id;
}
async function open(page: Page, title: string, words: string): Promise<void> {
  await (await openSidebar(page)).getByRole("link", { name: title, exact: true }).click({ timeout: 30_000 });
  await expect(editor(page)).toContainText(words, { timeout: 30_000 });
}
/** Selects a block as a click on it does, then presses a key. */
async function pressOn(page: Page, block: ReturnType<typeof image>, key: "c" | "x"): Promise<void> {
  await block.click({ position: { x: 2, y: 2 } });
  await expect(block).toHaveClass(/ProseMirror-selectednode/);
  await page.keyboard.press(`ControlOrMeta+${key}`);
}

test.describe("positive", () => {
  test("a picture and a file copied to another page are seen by a guest who can open only that page, and outlive the first", async ({ browser }, info) => {
    const { workspaceId, owner, gus, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await owner.page.keyboard.type("plan words");
    await saved(owner.page);
    await (await shareWithGus(owner.page, "view")).getByRole("button", { name: "Done" }).click();
    const sourceId = await withSource(owner.page, workspaceId);
    const theirs = await filesOn(sourceId);
    expect(theirs).toHaveLength(2);
    for (const block of [image, file]) {
      await open(owner.page, "Source", "source words");
      await pressOn(owner.page, block(owner.page), "c");
      await open(owner.page, "Plan", "plan words");
      await editor(owner.page).locator("p", { hasText: "plan words" }).click();
      await owner.page.keyboard.press("ControlOrMeta+v");
      await expect(block(owner.page)).toBeVisible();
    }
    await expect.poll(() => filesOn(planId), { timeout: 30_000 }).toHaveLength(2);
    const mine = await filesOn(planId);
    await expect.poll(async () => (await namesOf(owner.page)).sort(), { timeout: 30_000 }).toEqual(mine);
    expect(mine.filter((id) => theirs.includes(id))).toEqual([]);
    await saved(owner.page);
    await open(gus.page, "Plan", "plan words");
    await expect.poll(() => pixel(gus.page), { timeout: 30_000 }).toBe(1);
    await expect(file(gus.page)).toContainText("brief");
    const read = () => gus.page.evaluate((ids) => Promise.all(ids.map(async (id) => (await fetch(`/api/attachments/${id}`, { cache: "no-store" })).status)), [...mine, ...theirs]);
    expect(await read()).toEqual([200, 200, 404, 404]);
    await query("DELETE FROM app.page WHERE id = $1", [sourceId]);
    expect((await read()).slice(0, 2)).toEqual([200, 200]);
    await gus.page.screenshot({ path: info.outputPath("pasted.png") });
  });

  test("a picture cut from a page comes back where it is pasted, with no second file", async ({ browser }) => {
    const { workspaceId, owner } = await ownerAndGuest(browser);
    const sourceId = await withSource(owner.page, workspaceId);
    const before = await filesOn(sourceId);
    await pressOn(owner.page, image(owner.page), "x");
    await expect(image(owner.page)).toHaveCount(0);
    await editor(owner.page).locator("p", { hasText: "The end." }).click();
    await owner.page.keyboard.press("ControlOrMeta+v");
    await expect(image(owner.page)).toHaveCount(1);
    await expect.poll(() => pixel(owner.page), { timeout: 30_000 }).toBe(1);
    await saved(owner.page);
    expect((await namesOf(owner.page)).sort()).toEqual(before);
    expect(await filesOn(sourceId)).toEqual(before);
  });
});

test.describe("negative", () => {
  test("a web page's own marks in what is pasted never stop the page from saving", async ({ browser }) => {
    const { owner, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await editor(owner.page).evaluate((dom) => {
      const data = new DataTransfer();
      data.setData("text/html", '<blockquote id="12"><p>quoted</p></blockquote><ol start="0"><li>first</li></ol><table><tr><td align="justify">cell</td></tr></table><figure data-type="image" data-url="javascript:alert(1)"></figure><p>after</p>');
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: data });
      dom.dispatchEvent(event);
    });
    for (const words of ["quoted", "first", "cell", "after"]) await expect(editor(owner.page)).toContainText(words);
    await expect(image(owner.page)).toHaveCount(0);
    await saved(owner.page);
    // On the server, as the page service took it.
    const stored = async () => {
      const rows = await query<{ bytes: Buffer }>("SELECT snapshot AS bytes FROM page_bodies.page_body WHERE page_id = $1 UNION ALL SELECT update FROM page_bodies.page_update WHERE page_id = $1", [planId]);
      return rows.map((r) => r.bytes.toString("latin1")).join("");
    };
    await expect.poll(stored, { timeout: 30_000 }).toContain("quoted");
    await expect(editor(owner.page)).toContainText("cell");
  });
});

test.describe("edge cases", () => {
  test("a picture pasted while offline has its copy once the network is back", async ({ browser }) => {
    const { workspaceId, owner, network, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await owner.page.keyboard.type("plan words");
    await saved(owner.page);
    const sourceId = await withSource(owner.page, workspaceId);
    const theirs = await filesOn(sourceId);
    await pressOn(owner.page, image(owner.page), "c");
    await open(owner.page, "Plan", "plan words");
    await editor(owner.page).locator("p", { hasText: "plan words" }).click();
    await network.off();
    await owner.page.keyboard.press("ControlOrMeta+v");
    await expect(image(owner.page)).toHaveCount(1);
    expect(theirs).toContain((await namesOf(owner.page))[0]);
    expect(await filesOn(planId)).toEqual([]);
    await network.on();
    await expect.poll(() => filesOn(planId), { timeout: 60_000 }).toHaveLength(1);
    await expect.poll(() => namesOf(owner.page)).toEqual(await filesOn(planId));
  });

  test("a picture pasted on a page that is left at once has its copy when the page is opened again", async ({ browser }) => {
    const { workspaceId, owner, planId } = await ownerAndGuest(browser);
    await editor(owner.page).click();
    await owner.page.keyboard.type("plan words");
    await saved(owner.page);
    await withSource(owner.page, workspaceId);
    await pressOn(owner.page, image(owner.page), "c");
    await open(owner.page, "Plan", "plan words");
    await editor(owner.page).locator("p", { hasText: "plan words" }).click();
    // The answer is held back until the page has been left.
    await owner.page.evaluate(() => {
      const send = window.fetch.bind(window);
      const state = window as unknown as { asked: number; release: () => void };
      state.asked = 0;
      const gate = new Promise<void>((resolve) => (state.release = resolve));
      window.fetch = async (input, init) => {
        const answer = await send(input, init);
        if (String(input).endsWith("/copies") && ++state.asked === 1) await gate;
        return answer;
      };
    });
    await owner.page.keyboard.press("ControlOrMeta+v");
    await expect(image(owner.page)).toHaveCount(1);
    await expect.poll(() => filesOn(planId), { timeout: 30_000 }).toHaveLength(1);
    await saved(owner.page);
    await open(owner.page, "Source", "source words");
    await owner.page.evaluate(() => (window as unknown as { release: () => void }).release());
    await open(owner.page, "Plan", "plan words");
    await expect.poll(() => namesOf(owner.page), { timeout: 30_000 }).toEqual(await filesOn(planId));
  });
});
