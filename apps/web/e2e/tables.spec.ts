import { expect, test, type Page } from "@playwright/test";
import { addProperty, cell, cellsOf, grid, newDatabase, one, tableWithStatus } from "./databases.ts";
import { closeContexts, newEmail, newWorkspace, phone, signIn } from "./helpers.ts";

/**
 * Editing a table by clicking (decision 0130), in real browsers: which of a press, a field losing the keyboard and a
 * click comes first is theirs to say, and Safari gives a pressed button no keyboard at all.
 */
test.afterEach(closeContexts);

const signedIn = async (browser: Parameters<typeof signIn>[0]): Promise<Page> => (await signIn(browser, newWorkspace().invite, "Ada")).page;
/** A click, or on a phone a tap. */
const press = (_page: Page, target: ReturnType<typeof cell>) => (phone() ? target.tap() : target.click());
const list = (page: Page, row: string) => page.getByRole("dialog", { name: `Status of ${row}` });

test.describe("positive", () => {
  test("one click opens a cell, and clicking the next saves it and opens that one", async ({ browser }) => {
    const page = await signedIn(browser);
    await newDatabase(page, ["First", "Second"]);
    await addProperty(page, "Notes", async () => {});
    await press(page, cell(page, "Notes", "First"));
    await expect(page.getByLabel("Edit Notes")).toBeFocused();
    await page.keyboard.type("one");
    await press(page, cell(page, "Notes", "Second"));
    await expect(cell(page, "Notes", "First")).toHaveText("one");
    await expect(page.getByLabel("Edit Notes")).toBeFocused();
    await page.keyboard.type("two");
    await page.keyboard.press("Enter");
    await expect(cell(page, "Notes", "Second")).toHaveText("two");
    // Enter leaves the table with the keyboard: the arrows go on from there.
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Edit Notes")).toHaveValue("one");
  });

  test("a status is made, coloured and chosen again from its list, and reaches the server", async ({ browser }) => {
    const page = await signedIn(browser);
    const { databaseId, rowId } = await tableWithStatus(page);
    await press(page, cell(page, "Status", "First"));
    await page.getByLabel("Edit Status").fill("Doing");
    await page.getByLabel("Edit Status").press("Enter");
    await expect(cell(page, "Status", "First")).toHaveText("Doing");
    await page.getByRole("button", { name: "Status", exact: true }).click();
    const menu = page.getByRole("dialog", { name: "Property Status" });
    await menu.getByRole("button", { name: "Colour of Doing: Grey" }).click();
    await page.getByRole("menuitemradio", { name: "Rose" }).click();
    await expect(menu.getByRole("button", { name: "Colour of Doing: Rose" })).toBeVisible();
    await menu.getByLabel("Name of option Doing").fill("In hand");
    await menu.getByRole("button", { name: "Close" }).click();
    await expect(cell(page, "Status", "First").locator(".chip")).toHaveAttribute("data-tint", "rose");
    await expect(cell(page, "Status", "First")).toHaveText("In hand");
    await press(page, cell(page, "Status", "First"));
    await list(page, "First").getByRole("option", { name: "No value" }).click();
    await expect(cell(page, "Status", "First")).toHaveText("");
    await expect
      .poll(async () => (await one<{ property: { options: unknown[] } }>("SELECT property FROM app.database_property WHERE database_id = $1", [databaseId]))?.property.options, { timeout: 30_000 })
      .toEqual([expect.objectContaining({ name: "In hand", color: "rose" })]);
    await expect.poll(() => cellsOf(rowId), { timeout: 30_000 }).toEqual({});
  });
});

test.describe("negative", () => {
  test("Escape saves nothing, and a value that can't be saved keeps its cell open when another is clicked", async ({ browser }) => {
    const page = await signedIn(browser);
    await newDatabase(page, ["First"]);
    await addProperty(page, "Notes", async () => {});
    await addProperty(page, "Cost", async (panel) => void (await panel.getByLabel("Type").selectOption("number")));
    await press(page, cell(page, "Notes", "First"));
    await page.keyboard.type("nope");
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("Edit Notes")).toHaveCount(0);
    await expect(cell(page, "Notes", "First")).toHaveText("");
    await press(page, cell(page, "Cost", "First"));
    await page.keyboard.type("twelve");
    await press(page, cell(page, "Notes", "First"));
    await expect(page.getByRole("alert")).toHaveText("Enter a number.");
    await expect(page.getByLabel("Edit Cost")).toBeFocused();
    await expect(page.getByLabel("Edit Cost")).toHaveValue("twelve");
    await expect(page.getByLabel("Edit Notes")).toHaveCount(0);
    // The reason is all in view, not cut off by the cell.
    await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(cell(page, "Cost", "First")).toHaveText("");
  });

  test("Escape in the property menu drops the name being typed; a click outside saves it", async ({ browser }) => {
    test.skip(phone(), "a phone's menu fills the screen: there is no outside");
    const page = await signedIn(browser);
    await tableWithStatus(page);
    await page.getByRole("button", { name: "Status", exact: true }).click();
    await page.getByRole("dialog", { name: "Property Status" }).getByLabel("Name").first().fill("Nope");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Status", exact: true }).click();
    await page.getByRole("dialog", { name: "Property Status" }).getByLabel("Name").first().fill("Stage");
    await grid(page).getByRole("rowheader").first().click();
    await expect(page.getByRole("button", { name: "Stage", exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("a click lands on the row it was on, though saving the last cell sorts the rows anew", async ({ browser }) => {
    const page = await signedIn(browser);
    await newDatabase(page, ["First", "Second", "Third"]);
    await addProperty(page, "Notes", async () => {});
    await page.getByRole("button", { name: /^Sort/ }).click();
    await page.getByRole("button", { name: "Add a sort" }).click();
    await page.getByLabel("Sort 1 property").selectOption({ label: "Notes" });
    await page.getByRole("button", { name: /^Sort/ }).click();
    for (const [row, text] of [["First", "a"], ["Second", "b"], ["Third", "c"]] as const) {
      await press(page, cell(page, "Notes", row));
      await page.getByLabel("Edit Notes").fill(text);
      await page.getByLabel("Edit Notes").press("Enter");
      await expect(cell(page, "Notes", row)).toHaveText(text);
    }
    await expect(grid(page).getByRole("rowheader")).toHaveText([/First/, /Second/, /Third/]);
    // First is to go last; the click after it was aimed at Second, where Second was.
    await press(page, cell(page, "Notes", "First"));
    await page.getByLabel("Edit Notes").fill("z");
    const at = (await cell(page, "Notes", "Second").boundingBox())!;
    if (phone()) await page.touchscreen.tap(at.x + 30, at.y + at.height / 2);
    else {
      await page.mouse.move(at.x + 30, at.y + at.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(400);
      await page.mouse.up();
    }
    await expect(page.getByLabel("Edit Notes")).toHaveValue("b");
    await page.keyboard.press("Escape");
    await expect(grid(page).getByRole("rowheader")).toHaveText([/Second/, /Third/, /First/]);
  });

  for (const touch of [false, true]) {
    test(`a ${touch ? "tap" : "press"} that closes a list lands on the row it was on, though the choice sorts the rows anew`, async ({ browser }) => {
      test.skip(phone(), "a phone's list fills the screen: there is no outside");
      const { invite } = newWorkspace();
      const page = (await signIn(browser, invite, "Ada", newEmail("Ada"), undefined, touch ? { hasTouch: true } : {})).page;
      await newDatabase(page, ["First", "Second", "Third"]);
      await addProperty(page, "Notes", async () => {});
      await addProperty(page, "Tags", async (panel) => void (await panel.getByLabel("Type").selectOption("multiSelect")));
      for (const [row, tag] of [["First", "a"], ["Second", "b"], ["Third", "c"]] as const) {
        await cell(page, "Tags", row).click();
        await page.getByLabel("Edit Tags").fill(tag);
        await page.getByLabel("Edit Tags").press("Enter");
        await expect(cell(page, "Tags", row)).toHaveText(tag);
        await page.keyboard.press("Escape");
        await cell(page, "Notes", row).click();
        await page.getByLabel("Edit Notes").fill(row);
        await page.getByLabel("Edit Notes").press("Enter");
      }
      await page.getByRole("button", { name: /^Sort/ }).click();
      await page.getByRole("button", { name: "Add a sort" }).click();
      await page.getByLabel("Sort 1 property").selectOption({ label: "Tags" });
      await page.getByRole("button", { name: /^Sort/ }).click();
      await expect(grid(page).getByRole("rowheader")).toHaveText([/First/, /Second/, /Third/]);
      // Without "a", First goes to the end once the list closes.
      await cell(page, "Tags", "First").click();
      const tags = page.getByRole("dialog", { name: "Tags of First" });
      await tags.getByRole("option", { name: "a", exact: true }).click();
      await expect(cell(page, "Tags", "First")).toHaveText("");
      const at = (await cell(page, "Notes", "Second").boundingBox())!;
      if (touch) await page.touchscreen.tap(at.x + 30, at.y + at.height / 2);
      else await page.mouse.click(at.x + 30, at.y + at.height / 2, { delay: 300 });
      await expect(page.getByLabel("Edit Notes")).toHaveValue("Second");
      await expect(tags).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(grid(page).getByRole("rowheader").first()).not.toHaveText(/First/);
    });
  }

  test("a double-click on a cell with a list only opens it, and Open works beside a name being typed", async ({ browser }) => {
    test.skip(phone(), "a mouse's");
    const page = await signedIn(browser);
    await tableWithStatus(page);
    await cell(page, "Status", "First").dblclick();
    await expect(list(page, "First")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await grid(page).getByRole("rowheader").locator(".row-title").click();
    await page.getByLabel("Row title").fill("Renamed");
    await grid(page).getByRole("button", { name: /^Open/ }).click();
    await expect(page.getByLabel("Page title")).toHaveValue("Renamed");
  });
});
