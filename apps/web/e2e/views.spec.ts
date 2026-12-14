import { expect, test, type Page } from "@playwright/test";
import { cellsOf, grid, one, sidebar, tableWithStatus } from "./databases.ts";
import { closeContexts, networkSwitch, newWorkspace, signIn, openSidebar, phone } from "./helpers.ts";

/**
 * Views on the whole stack (M3 PR 4): a board whose cards are dragged between columns, by mouse and on a phone's touch
 * screen, and filters and sorts that reach another member, since views are stored on the server with the database.
 */

const board = (page: Page) => page.getByRole("region", { name: "Board" });
const column = (page: Page, name: string) => board(page).getByRole("group", { name: new RegExp(`^${name}, `) });
const card = (page: Page, title: string) => board(page).locator(".card", { hasText: title });

/** Sets a row's Status by typing an option, which the cell adds if it is new. */
async function setStatus(page: Page, row: string, status: string): Promise<void> {
  await grid(page).getByRole("gridcell", { name: `Status, ${row}` }).dblclick();
  await page.getByLabel("Edit Status").fill(status);
  await page.getByLabel("Edit Status").press("Enter");
  await expect(grid(page).getByRole("gridcell", { name: `Status, ${row}` })).toHaveText(status);
}
async function addRow(page: Page, title: string, count: number): Promise<void> {
  await page.getByRole("button", { name: "+ New row" }).click();
  await expect(grid(page).getByRole("rowheader")).toHaveCount(count);
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await expect(grid(page).getByRole("rowheader").nth(count - 1)).toHaveText(new RegExp(title));
}
/** A database with First (Doing) and Second (Done), and the id of First. */
async function twoRows(page: Page): Promise<{ databaseId: string; rowId: string }> {
  const made = await tableWithStatus(page);
  await setStatus(page, "First", "Doing");
  await addRow(page, "Second", 2);
  await setStatus(page, "Second", "Done");
  return made;
}
async function addBoard(page: Page): Promise<void> {
  await page.getByRole("button", { name: "+ Add a view" }).click();
  await page.getByRole("button", { name: "▥ Board" }).click();
  await expect(page.getByRole("tab", { name: /Board/ })).toHaveAttribute("aria-selected", "true");
  await board(page).waitFor();
}
const optionId = async (databaseId: string, name: string) =>
  (await one<{ property: { options: Array<{ id: string; name: string }> } }>("SELECT property FROM app.database_property WHERE database_id = $1", [databaseId]))!.property.options.find((o) => o.name === name)!.id;
const storedView = async (databaseId: string, name: string) =>
  (await one<{ view: { filters: unknown[]; sorts: unknown[] } }>("SELECT view FROM app.database_view WHERE database_id = $1 AND view->>'name' = $2", [databaseId, name]))?.view;

/** Drags with the mouse from one element's middle to a point, in steps, as a person's hand does. */
async function mouseDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}
const middle = async (page: Page, title: string) => {
  const box = (await card(page, title).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

/**
 * Drags with a finger: rests on the card past the long press, then moves. Chromium takes real touches through the
 * DevTools protocol; WebKit has no way to send a moving touch, so there the same pointer and touch events are sent to
 * the page, which still checks the board's own handling at a phone's size.
 */
async function touchDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const steps = Array.from({ length: 10 }, (_, i) => ({ x: from.x + ((to.x - from.x) * (i + 1)) / 10, y: from.y + ((to.y - from.y) * (i + 1)) / 10 }));
  if (test.info().project.use.browserName === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
    await page.waitForTimeout(500);
    for (const point of steps) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    return;
  }
  await page.evaluate(
    async ({ from, steps }) => {
      const send = (type: string, x: number, y: number, target: EventTarget = window) =>
        target.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerType: "touch", isPrimary: true, bubbles: true, button: type === "pointerdown" ? 0 : -1 }));
      send("pointerdown", from.x, from.y, document.elementFromPoint(from.x, from.y)!);
      await new Promise((resolve) => setTimeout(resolve, 500));
      for (const p of steps) send("pointermove", p.x, p.y);
      send("pointerup", steps.at(-1)!.x, steps.at(-1)!.y);
    },
    { from, steps },
  );
}

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("a card dragged to another column sets its value on the server and on another member's board", async ({ browser }) => {
    // At 375 px the board's last column is off the screen, and the board doesn't scroll while a card is dragged; on a
    // phone a card's value is set by opening it (docs/design/m1b-acceptance.md, "Phones").
    test.skip(phone(), "the board doesn't scroll while dragging: the target column is off a phone's screen");
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const { databaseId, rowId } = await twoRows(a.page);
    await addBoard(a.page);
    await expect(board(a.page).getByRole("group")).toHaveText([/No value/, /Doing/, /Done/]);
    await expect(column(a.page, "Doing").locator(".card")).toHaveText([/First/]);
    const done = (await column(a.page, "Done").boundingBox())!;
    await mouseDrag(a.page, await middle(a.page, "First"), { x: done.x + done.width / 2, y: done.y + done.height - 4 });
    await expect(column(a.page, "Done").locator(".card")).toHaveText([/Second/, /First/]);
    await expect(a.page.getByText("Moved “First” to Done.")).toBeAttached();
    const doneId = await optionId(databaseId, "Done");
    await expect.poll(async () => Object.values((await cellsOf(rowId)) ?? {}), { timeout: 30_000 }).toEqual([doneId]);
    // The other member has the board too, with the card where it was dropped.
    await (await openSidebar(b.page)).getByRole("link", { name: /Untitled/ }).click({ timeout: 30_000 });
    await b.page.getByRole("tab", { name: /Board/ }).click({ timeout: 30_000 });
    await expect(column(b.page, "Done").locator(".card")).toHaveText([/Second/, /First/], { timeout: 30_000 });
    // Deleting the board takes it off the server, and off the other member's tabs.
    await a.page.getByRole("button", { name: "View settings" }).click();
    await a.page.getByRole("button", { name: "Delete this view" }).click();
    await expect.poll(async () => (await one<{ n: number }>("SELECT count(*)::int AS n FROM app.database_view WHERE database_id = $1", [databaseId]))?.n, { timeout: 30_000 }).toBe(1);
    await expect(b.page.getByRole("tab")).toHaveText([/Table/], { timeout: 30_000 });
    await expect(a.page.getByRole("region", { name: "Couldn't save" })).toHaveCount(0);
  });

  test("a view's filters and sorts reach another member", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const b = await signIn(browser, invite, "Grace");
    const { databaseId } = await twoRows(a.page);
    await addRow(a.page, "Third", 3);
    await a.page.getByRole("button", { name: /^Sort/ }).click();
    await a.page.getByRole("button", { name: "+ Add a sort" }).click();
    await a.page.getByLabel("Sort 1 direction").selectOption("desc");
    await expect(grid(a.page).getByRole("rowheader")).toHaveText([/Third/, /Second/, /First/]);
    await a.page.getByRole("button", { name: /^Filter/ }).click();
    await a.page.getByRole("button", { name: "+ Add a filter" }).click();
    await a.page.getByLabel("Filter 1 property").selectOption({ label: "Status" });
    await a.page.getByLabel("Filter 1 condition").selectOption({ label: "is not" });
    await a.page.getByLabel("Filter 1 value").selectOption({ label: "Done" });
    // Third has no Status, and "is not" never matches a blank select (formula-semantics.md, Filter): only First is left.
    await expect(grid(a.page).getByRole("rowheader")).toHaveText([/First/]);
    await expect.poll(async () => (await storedView(databaseId, "Table"))?.filters.length, { timeout: 30_000 }).toBe(1);
    expect((await storedView(databaseId, "Table"))!.sorts).toEqual([{ propertyId: "title", direction: "desc" }]);
    await (await openSidebar(b.page)).getByRole("link", { name: /Untitled/ }).click({ timeout: 30_000 });
    await expect(grid(b.page).getByRole("rowheader")).toHaveText([/First/], { timeout: 30_000 });
    // Taking the filter off on the other device shows every row in the shared sort.
    await b.page.getByRole("button", { name: "Filter (1)" }).click();
    await b.page.getByRole("button", { name: "Remove filter 1" }).click();
    await expect(grid(b.page).getByRole("rowheader")).toHaveText([/Third/, /Second/, /First/]);
    await expect(grid(a.page).getByRole("rowheader")).toHaveText([/Third/, /Second/, /First/], { timeout: 30_000 });
    await expect(b.page.getByRole("button", { name: "Sort (1)" })).toBeVisible();
  });
});

test.describe("negative", () => {
  test("a change to a view deleted on the server meanwhile is listed under \"Couldn't save\"", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada");
    const network = await networkSwitch(a.context);
    const { databaseId } = await tableWithStatus(a.page);
    await expect.poll(async () => storedView(databaseId, "Table"), { timeout: 30_000 }).toBeTruthy();
    await network.off();
    await a.page.getByRole("button", { name: /^Sort/ }).click();
    await a.page.getByRole("button", { name: "+ Add a sort" }).click();
    await expect(a.page.getByRole("button", { name: "Sort (1)" })).toBeVisible();
    await one("DELETE FROM app.database_view WHERE database_id = $1", [databaseId]);
    await network.on();
    const list = a.page.getByRole("region", { name: "Couldn't save" });
    await expect(list).toContainText("Changing the view “Table”", { timeout: 30_000 });
    // The server's state took the view off the device, so the rows show unsorted, with no view to choose.
    await expect(a.page.getByRole("tab")).toHaveCount(0);
    await expect(grid(a.page).getByRole("rowheader")).toHaveText([/First/]);
  });
});

test.describe("edge cases", () => {
  test("on a phone, a long press lifts a card and a drag drops it in another column", async ({ browser }) => {
    const { invite } = newWorkspace();
    const a = await signIn(browser, invite, "Ada", undefined, undefined, { hasTouch: true });
    // The rows are made at a desktop's size, then the board is used at a phone's.
    const { databaseId } = await twoRows(a.page);
    await addRow(a.page, "Third", 3);
    let third = "";
    await expect
      .poll(async () => (third = (await one<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1 AND title = 'Third'", [databaseId]))?.id ?? ""), { timeout: 30_000 })
      .not.toBe("");
    await addBoard(a.page);
    await a.page.setViewportSize({ width: 390, height: 844 });
    // The app lays itself out for a phone a moment after the window narrows (the phone bar, its Pages button): measure after.
    await expect(a.page.getByRole("button", { name: /^Pages/ })).toBeVisible();
    // Third has no Status; Doing is the next column, partly on screen beside it.
    await expect(column(a.page, "No value").locator(".card")).toHaveText([/Third/]);
    const doing = (await column(a.page, "Doing").boundingBox())!;
    expect(doing.x).toBeLessThan(390);
    await touchDrag(a.page, await middle(a.page, "Third"), { x: Math.min(doing.x + 24, 380), y: doing.y + doing.height - 4 });
    await expect(column(a.page, "Doing").locator(".card")).toHaveText([/First/, /Third/]);
    const doingId = await optionId(databaseId, "Doing");
    await expect.poll(async () => Object.values((await cellsOf(third)) ?? {}), { timeout: 30_000 }).toEqual([doingId]);
    // A tap still opens a card.
    await card(a.page, "Second").tap();
    await expect(a.page.getByLabel("Page title")).toHaveValue("Second");
  });
});
