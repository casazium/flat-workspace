// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Property } from "@workspace/schema";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newProperty } from "../rows/databases.ts";
import { COLUMN_WIDTH, DEFAULT_VIEWPORT, HEADER_HEIGHT, OVERSCAN, PHONE_TITLE_WIDTH, ROW_HEIGHT, TITLE_WIDTH } from "./grid.ts";
import { cellsOf, PROPS, seedDatabase, sqliteRows, Table } from "./testing.tsx";

/**
 * The table (M3 PR 3): drawing only what is on screen, moving and editing with the keyboard, every type's editor, and
 * changing properties. Writes go through the app's real SQL on node:sqlite; what reaches the queue is checked as
 * PowerSync would record it.
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup(seed: Parameters<typeof seedDatabase>[1] = {}, editable = true) {
  const rows = sqliteRows();
  seedDatabase(rows, seed);
  const opened: string[] = [];
  const errors: unknown[] = [];
  render(<Table rows={rows} editable={editable} opened={opened} errors={errors} />);
  return { rows, opened, errors };
}
const grid = () => screen.getByRole("grid", { name: "Rows" });
const shownRows = () => within(grid()).queryAllByRole("rowheader").map((c) => c.querySelector(".row-title")?.textContent);
const cell = (property: string, row: string) => screen.getByRole("gridcell", { name: `${property}, ${row}` });
const key = (k: string, target: Element = grid()) => fireEvent.keyDown(target, { key: k });
const editor = (property: string) => screen.getByLabelText(`Edit ${property}`) as HTMLInputElement;
/** Types `text` into the open editor and presses Enter. */
function enter(property: string, text: string) {
  fireEvent.change(editor(property), { target: { value: text } });
  key("Enter", editor(property));
}
/** A tap with a finger or a pen, or a click with a mouse: the press, then the click it ends in. */
function press(target: Element, pointerType: "touch" | "pen" | "mouse") {
  fireEvent.pointerDown(target, { pointerType });
  fireEvent.click(target);
}
/** Selects a cell without leaving it open: a click opens it, and Escape goes back to the selected cell. */
function select(target: Element) {
  fireEvent.click(target);
  key("Escape", document.activeElement!);
}
/** Leaves the open field for somewhere else, as a press there does before its click. */
const leave = (field: Element = document.activeElement!) => fireEvent.blur(field);
const selected = () => grid().querySelector(".cell.active")?.getAttribute("aria-label") ?? grid().querySelector(".title-cell.active .row-title")?.textContent;

describe("positive", () => {
  it("draws each option in its colour", async () => {
    setup({ cells: (i) => ({ [PROPS.select.id]: i === 0 ? "o_todo" : "o_done" }) });
    const chip = (row: string) => cell("Status", row).querySelector(".chip")!;
    await waitFor(() => expect(shownRows()).toHaveLength(3));
    expect([chip("Row 1"), chip("Row 2")].map((c) => [c.textContent, c.getAttribute("data-tint")])).toEqual([["To do", "grey"], ["Done", "blue"]]);
  });
  // Under 0.2 s on a developer machine; a loaded shared CI runner has taken over 5 s, vitest's default limit.
  it("draws only the rows in view of 10,000, and the rows further down once scrolled there", async () => {
    setup({ count: 10_000 });
    await waitFor(() => expect(shownRows().length).toBeGreaterThan(0));
    const inView = Math.ceil((DEFAULT_VIEWPORT.height - HEADER_HEIGHT) / ROW_HEIGHT);
    expect(shownRows()).toHaveLength(inView + OVERSCAN);
    expect(shownRows()[0]).toBe("Row 1");
    expect(grid().getAttribute("aria-rowcount")).toBe("10001");
    // Rows are placed where their index puts them, so the scroll height is the whole table's.
    expect((grid().firstElementChild as HTMLElement).style.height).toBe(`${HEADER_HEIGHT + 10_000 * ROW_HEIGHT}px`);
    fireEvent.scroll(grid(), { target: { scrollTop: 5000 * ROW_HEIGHT } });
    await waitFor(() => expect(shownRows()).toContain("Row 5001"));
    expect(shownRows()).not.toContain("Row 1");
    expect(shownRows().length).toBeLessThanOrEqual(inView + 2 * OVERSCAN + 1);
  }, 20_000);

  it("edits each type from the keyboard, and queues one cell edit naming its property", async () => {
    const { rows } = setup({ count: 1 });
    await screen.findByRole("gridcell", { name: "Notes, Row 1" });
    select(cell("Notes", "Row 1"));
    // Typing starts an edit with what was typed.
    key("C");
    expect(editor("Notes").value).toBe("C");
    enter("Notes", "Call back");
    key("ArrowRight");
    key("Enter");
    enter("Cost", "1,250.5");
    key("ArrowRight");
    key("Enter");
    enter("Status", "Done");
    key("ArrowRight");
    key("Enter");
    enter("Tags", "Red");
    // Several can be chosen, so the list stays until Enter on nothing.
    key("Enter", editor("Tags"));
    key("ArrowRight");
    key("Enter");
    enter("Due", "2026-12-24");
    key("ArrowRight");
    key(" ");
    key("ArrowRight");
    key("Enter");
    enter("Owner", "Lin");
    key("ArrowRight");
    key("Enter");
    enter("Link", "example.com");
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toHaveProperty(PROPS.url.id));
    expect(cellsOf(rows, "r_00001")).toEqual({
      [PROPS.text.id]: "Call back",
      [PROPS.number.id]: 1250.5,
      [PROPS.select.id]: "o_done",
      [PROPS.multi.id]: ["o_red"],
      [PROPS.date.id]: "2026-12-24",
      [PROPS.checkbox.id]: true,
      [PROPS.person.id]: "u_lin",
      [PROPS.url.id]: "https://example.com",
    });
    expect(rows.queue.map((q) => [q.table, q.props])).toEqual(Object.values(PROPS).map((p) => ["row_values", [p.id]]));
    // Each shows as a person reads it.
    await waitFor(() => expect(cell("Cost", "Row 1").textContent).toBe("1,250.5"));
    expect(cell("Status", "Row 1").textContent).toBe("Done");
    expect(within(cell("Shipped", "Row 1")).getByRole("img", { name: "Checked" })).toBeTruthy();
    expect(cell("Owner", "Row 1").textContent).toBe("Lin");
    expect(within(cell("Link", "Row 1")).getByRole("link").getAttribute("href")).toBe("https://example.com");
  });

  it("adds a select's new option with the cell, in one change", async () => {
    const { rows } = setup({ count: 1 });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Status, Row 1" }));
    enter("Status", "Blocked");
    await waitFor(() => expect(cell("Status", "Row 1").textContent).toBe("Blocked"));
    expect(rows.queue.map((q) => q.table)).toEqual(["database_property", "row_values"]);
    const status = JSON.parse((rows.db.prepare("SELECT property FROM database_property WHERE id = ?").get(PROPS.select.id) as { property: string }).property) as { options: Array<{ id: string; name: string }> };
    expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.select.id]: status.options.find((o) => o.name === "Blocked")!.id });
  });

  it("adds rows, renames one in place, opens one, and moves one to the trash", async () => {
    const { rows, opened } = setup({ count: 1 });
    await screen.findByText("Row 1");
    fireEvent.click(screen.getByRole("button", { name: "+ New row" }));
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Untitled"]));
    // The new row becomes the active one once its write returns, which may be just after it is drawn; the table has
    // the keys, so typing names it.
    await waitFor(() => expect(grid().querySelector(".title-cell.active .row-title")?.textContent).toBe("Untitled"));
    expect(document.activeElement).toBe(grid());
    key("S", document.activeElement!);
    const title = screen.getByLabelText("Row title") as HTMLInputElement;
    expect(title.value).toBe("S");
    fireEvent.change(title, { target: { value: "Ship it" } });
    key("Enter", title);
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Ship it"]));
    fireEvent.click(screen.getByRole("button", { name: "Open Ship it" }));
    expect(opened).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Move Row 1 to the trash" }));
    await waitFor(() => expect(shownRows()).toEqual(["Ship it"]));
    expect(rows.queue.map((q) => [q.op, q.table ?? "page"])).toEqual([
      ["PUT", "page"],
      ["PUT", "row_values"],
      ["PATCH", "page"],
      ["PATCH", "page"],
    ]);
  });

  it("adds a property and names it, changes its type, adds and removes options, and moves it", async () => {
    const { rows } = setup({ properties: [PROPS.text, PROPS.number], count: 1 });
    await screen.findByRole("gridcell", { name: "Notes, Row 1" });
    fireEvent.click(screen.getByRole("button", { name: "Add a property" }));
    const adding = await screen.findByRole("dialog", { name: "New property" });
    fireEvent.click(within(adding).getByRole("button", { name: "Add property" }));
    const menu = await screen.findByRole("dialog", { name: "Property Property" });
    fireEvent.change(within(menu).getByLabelText("Name"), { target: { value: "Stage" } });
    key("Enter", within(menu).getByLabelText("Name"));
    await screen.findByRole("button", { name: "Stage" });
    fireEvent.click(screen.getByRole("button", { name: "Stage" }));
    const stage = await screen.findByRole("dialog", { name: "Property Stage" });
    fireEvent.change(within(stage).getByLabelText("Type"), { target: { value: "select" } });
    const options = await screen.findByRole("region", { name: "Options" });
    fireEvent.change(within(options).getByLabelText("New option"), { target: { value: "Draft" } });
    fireEvent.click(within(options).getByRole("button", { name: "Add option" }));
    // Each option in the colour of its place (decision 0124).
    expect(await within(options).findByRole("button", { name: "Colour of Draft: Grey" })).toBeTruthy();
    fireEvent.change(within(options).getByLabelText("New option"), { target: { value: "Final" } });
    fireEvent.click(within(options).getByRole("button", { name: "Add option" }));
    await within(options).findByLabelText("Name of option Final");
    fireEvent.click(within(options).getByRole("button", { name: "Remove option Draft" }));
    await waitFor(() => expect(within(options).queryByLabelText("Name of option Draft")).toBeNull());
    fireEvent.click(within(screen.getByRole("dialog", { name: "Property Stage" })).getByRole("button", { name: "Move left" }));
    await waitFor(() => expect(within(grid()).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Name", "Notes", "Stage", "Cost"]));
    const stored = JSON.parse((rows.db.prepare("SELECT property FROM database_property WHERE json_extract(property, '$.name') = 'Stage'").get() as { property: string }).property) as Property;
    expect(stored).toMatchObject({ type: "select", options: [{ name: "Final", color: "blue" }] });
    expect(stored.version).toBe(5);
  });

  it("deletes a property, undoes it, and restores another from the deleted ones", async () => {
    setup({ properties: [PROPS.text, PROPS.number, { ...PROPS.date, deletedAt: "2026-12-01T00:00:00.000Z" }], count: 1 });
    fireEvent.click(await screen.findByRole("button", { name: "Notes" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Property Notes" })).getByRole("button", { name: "Delete property" }));
    const undo = await screen.findByRole("status");
    expect(undo.textContent).toContain("Deleted “Notes”.");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Notes" })).toBeNull());
    expect(screen.getByText("Deleted properties (2)")).toBeTruthy();
    fireEvent.click(within(undo).getByRole("button", { name: "Undo" }));
    await screen.findByRole("button", { name: "Notes" });
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore Due" }));
    await screen.findByRole("button", { name: "Due" });
    expect(screen.queryByText(/Deleted properties/)).toBeNull();
  });
});

describe("positive, tapping", () => {
  it("opens a cell and a row's name for typing with one tap of a finger", async () => {
    const { rows } = setup({ count: 1 });
    await screen.findByRole("gridcell", { name: "Notes, Row 1" });
    press(cell("Notes", "Row 1"), "touch");
    enter("Notes", "Call back");
    const title = screen.getByText("Row 1").closest("[role=rowheader]")!;
    press(title, "touch");
    const name = screen.getByLabelText("Row title") as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Ship it" } });
    key("Enter", name);
    await waitFor(() => expect(shownRows()).toEqual(["Ship it"]));
    expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.text.id]: "Call back" });
  });
});

describe("negative, tapping", () => {
  it("opens the row and nothing for typing with a tap on Open", async () => {
    const { opened } = setup({ count: 2 });
    await screen.findByText("Row 1");
    press(screen.getByRole("button", { name: "Open Row 1" }), "touch");
    expect(opened).toHaveLength(1);
    expect(screen.queryByLabelText("Row title")).toBeNull();
  });

  it("opens nothing for a viewer's tap", async () => {
    const { rows } = setup({ count: 1 }, false);
    await screen.findByText("Row 1");
    press(cell("Notes", "Row 1"), "touch");
    press(screen.getByText("Row 1").closest("[role=rowheader]")!, "touch");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(rows.queue).toEqual([]);
  });
});

/** The window as a phone's (true) or a desktop's, for useNarrow. */
const narrowScreen = (matches: boolean) =>
  vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);

describe("positive, on a phone", () => {
  it("keeps Open in the names' column on a phone", async () => {
    narrowScreen(true);
    const { opened } = setup({ count: 1 });
    await screen.findByText("Row 1");
    fireEvent.click(screen.getByRole("button", { name: "Open Row 1" }));
    expect(opened).toHaveLength(1);
  });
});

describe("negative, on a phone", () => {
  it("has no × in the names' column, where a desktop has one", async () => {
    narrowScreen(true);
    setup({ count: 2 });
    await screen.findByText("Row 1");
    expect(screen.queryByRole("button", { name: /to the trash/ })).toBeNull();
    cleanup();
    vi.restoreAllMocks();
    narrowScreen(false);
    setup({ count: 2 });
    await screen.findByText("Row 1");
    expect(screen.getAllByRole("button", { name: /to the trash/ })).toHaveLength(2);
  });
});

describe("negative", () => {
  it("refuses a value the type can't hold, keeps the editor open with the reason, and writes nothing", async () => {
    const { rows } = setup({ count: 1 });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Cost, Row 1" }));
    enter("Cost", "twelve");
    expect(screen.getByRole("alert").textContent).toBe("Enter a number.");
    expect(editor("Cost").getAttribute("aria-invalid")).toBe("true");
    // Leaving the field doesn't save it either.
    fireEvent.blur(editor("Cost"));
    expect(screen.getByRole("alert")).toBeTruthy();
    // Escape gives up, and the value is as it was.
    key("Escape", editor("Cost"));
    expect(screen.queryByLabelText("Edit Cost")).toBeNull();
    fireEvent.click(cell("Owner", "Row 1"));
    expect(editor("Owner").value).toBe("");
    key("Escape", editor("Owner"));
    expect(rows.queue).toEqual([]);
    expect(cellsOf(rows, "r_00001")).toEqual({});
  });

  it("shows a viewer the table read-only: no editing, adding, trashing or property menus", async () => {
    const { rows } = setup({ count: 2, cells: () => ({ [PROPS.checkbox.id]: false }) }, false);
    await screen.findByText("Row 1");
    expect(grid().getAttribute("aria-readonly")).toBe("true");
    expect(screen.queryByRole("button", { name: "+ New row" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a property" })).toBeNull();
    expect(screen.queryByRole("button", { name: /to the trash/ })).toBeNull();
    expect((screen.getByRole("button", { name: "Notes" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(cell("Shipped", "Row 1"));
    fireEvent.click(cell("Notes", "Row 1"));
    key("Enter");
    key("x");
    key("Delete");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(rows.queue).toEqual([]);
    // They can still open a row.
    expect(screen.getByRole("button", { name: "Open Row 1" })).toBeTruthy();
  });

  it("won't name a property like another, or with a name the rules refuse", async () => {
    setup({ properties: [PROPS.text, PROPS.number], count: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Cost" }));
    const menu = await screen.findByRole("dialog", { name: "Property Cost" });
    const name = within(menu).getByLabelText("Name");
    for (const [typed, problem] of [
      ["Notes", "Another property has this name."],
      [" Cost", "A name can't start or end with a space, or hold line breaks or invisible characters."],
      ["", "A property needs a name."],
    ]) {
      fireEvent.change(name, { target: { value: typed } });
      key("Enter", name);
      expect(within(menu).getByRole("alert").textContent).toBe(problem);
      expect(name.getAttribute("aria-invalid")).toBe("true");
    }
    expect(screen.getByRole("button", { name: "Cost" })).toBeTruthy();
    expect(screen.getByText("No rows yet. Add one to start.")).toBeTruthy();
  });

  it("reports a write that fails on the device, and keeps the table as it was", async () => {
    const { rows, errors } = setup({ count: 1 });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Notes, Row 1" }));
    rows.failNextWrite();
    enter("Notes", "lost");
    await waitFor(() => expect(errors).toHaveLength(1));
    expect((errors[0] as Error).message).toBe("the database is closed");
    expect(cellsOf(rows, "r_00001")).toEqual({});
    expect(cell("Notes", "Row 1").textContent).toBe("");
  });
});

describe("positive, one click", () => {
  it("opens a cell, a name and a list with one click, and saves on going to the next", async () => {
    const { rows } = setup({ count: 2 });
    await screen.findByText("Row 1");
    press(cell("Notes", "Row 1"), "mouse");
    fireEvent.change(editor("Notes"), { target: { value: "Call" } });
    leave();
    press(cell("Cost", "Row 2"), "mouse");
    expect(document.activeElement).toBe(editor("Cost"));
    fireEvent.change(editor("Cost"), { target: { value: "7" } });
    leave();
    press(screen.getByText("Row 2").closest("[role=rowheader]")!, "mouse");
    const title = screen.getByLabelText("Row title");
    fireEvent.change(title, { target: { value: "Second" } });
    // Open stays beside a name being typed.
    expect(screen.getByRole("button", { name: "Open Row 2" })).toBeTruthy();
    leave(title);
    press(cell("Status", "Row 1"), "mouse");
    const list = screen.getByRole("dialog", { name: "Status of Row 1" });
    fireEvent.click(within(list).getByRole("option", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(grid());
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.text.id]: "Call", [PROPS.select.id]: "o_done" }));
    expect(cellsOf(rows, "r_00002")).toEqual({ [PROPS.number.id]: 7 });
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Second"]));
  });

  it("chooses several options at once, each shown as it's made, and takes one away", async () => {
    const { rows } = setup({ count: 1, properties: [{ ...PROPS.multi, options: [{ id: "o_red", name: "Red" }, { id: "o_big", name: "Big, heavy" }] } as Property], cells: () => ({ [PROPS.multi.id]: ["o_gone"] }) });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Tags, Row 1" }));
    const list = screen.getByRole("listbox");
    const on = () => within(list).getAllByRole("option").filter((o) => o.getAttribute("aria-selected") === "true").map((o) => o.textContent);
    fireEvent.click(within(list).getByRole("option", { name: "Big, heavy" }));
    fireEvent.click(within(list).getByRole("option", { name: "Red" }));
    expect(on()).toEqual(["Red", "Big, heavy"]);
    // An id whose option is gone goes too: the server refuses a cell with one.
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.multi.id]: ["o_big", "o_red"] }));
    fireEvent.click(within(list).getByRole("option", { name: "Big, heavy" }));
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.multi.id]: ["o_red"] }));
    fireEvent.click(within(list).getByRole("option", { name: "Red" }));
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({}));
    enter("Tags", "New one");
    await waitFor(() => expect(within(list).getByRole("option", { name: "New one" }).getAttribute("aria-selected")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("negative, one click", () => {
  it("writes nothing for cells opened and left as they were, whatever they hold", async () => {
    const { rows } = setup({ count: 1, cells: () => ({ [PROPS.date.id]: "2026-12-24T09:30:00.000Z", [PROPS.number.id]: "12 apples", [PROPS.url.id]: "https://a.test/", [PROPS.person.id]: "u_gone" }) });
    await screen.findByText("Row 1");
    for (const name of ["Notes", "Cost", "Due", "Link"]) {
      fireEvent.click(cell(name, "Row 1"));
      expect(editor(name)).toBeTruthy();
      leave(editor(name));
      expect(screen.queryByLabelText(`Edit ${name}`)).toBeNull();
      fireEvent.click(cell(name, "Row 1"));
      key("Enter", editor(name));
    }
    for (const name of ["Status", "Tags", "Owner"]) {
      fireEvent.click(cell(name, "Row 1"));
      fireEvent.change(editor(name), { target: { value: "D" } });
      fireEvent.pointerDown(document.body);
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(rows.queue).toEqual([]);
  });

  it("doesn't put back what someone else changed while a cell or a name was open, untouched", async () => {
    const { rows } = setup({ count: 1, cells: () => ({ [PROPS.text.id]: "old" }) });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Notes, Row 1" }));
    await act(async () => rows.databaseWrites.setCells("r_00001", { [PROPS.text.id]: "theirs" }));
    leave(editor("Notes"));
    await waitFor(() => expect(cell("Notes", "Row 1").textContent).toBe("theirs"));
    fireEvent.click(screen.getByRole("rowheader"));
    await act(async () => rows.writes.rename("r_00001", "Their name"));
    leave(screen.getByLabelText("Row title"));
    await waitFor(() => expect(shownRows()).toEqual(["Their name"]));
    expect(rows.queue).toHaveLength(2);
  });

  it("leaves the keyboard where a press elsewhere puts it", async () => {
    setup({ count: 1 });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Notes, Row 1" }));
    act(() => screen.getByRole("button", { name: "+ New row" }).focus());
    expect(screen.queryByLabelText("Edit Notes")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "+ New row" }));
    fireEvent.click(cell("Notes", "Row 1"));
    leave();
    expect(document.activeElement).not.toBe(grid());
    fireEvent.click(cell("Status", "Row 1"));
    fireEvent.pointerDown(document.body);
    expect(document.activeElement).not.toBe(grid());
  });

  it("keeps a value that can't be saved open when another cell is clicked, or the table's empty part", async () => {
    const { rows } = setup({ count: 1 });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Cost, Row 1" }));
    fireEvent.change(editor("Cost"), { target: { value: "twelve" } });
    leave();
    act(() => grid().focus());
    press(cell("Notes", "Row 1"), "mouse");
    expect(screen.queryByLabelText("Edit Notes")).toBeNull();
    expect(editor("Cost").value).toBe("twelve");
    expect(document.activeElement).toBe(editor("Cost"));
    act(() => grid().focus());
    key("x");
    expect(document.activeElement).toBe(editor("Cost"));
    act(() => grid().focus());
    key("Escape");
    expect(screen.queryByLabelText("Edit Cost")).toBeNull();
    expect(rows.queue).toEqual([]);
  });

  it("doesn't take a date typed halfway for no date", async () => {
    const { rows } = setup({ count: 1, cells: () => ({ [PROPS.date.id]: "2026-12-24" }) });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Due, Row 1" }));
    const field = editor("Due");
    fireEvent.change(field, { target: { value: "" } });
    Object.defineProperty(field, "validity", { configurable: true, value: { badInput: true } });
    leave(field);
    expect(screen.getByRole("alert").textContent).toBe("Finish the date, or clear it.");
    expect(rows.queue).toEqual([]);
    Object.defineProperty(field, "validity", { configurable: true, value: { badInput: false } });
    key("Enter", field);
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({}));
  });

  it("opens nothing for a press that ends choosing text, or on a link", async () => {
    setup({ count: 1, cells: () => ({ [PROPS.text.id]: "Some words", [PROPS.url.id]: "https://a.test/" }) });
    const notes = await screen.findByRole("gridcell", { name: "Notes, Row 1" });
    const chosen = vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false, anchorNode: notes.firstChild } as unknown as Selection);
    fireEvent.click(notes);
    expect(screen.queryByRole("textbox")).toBeNull();
    chosen.mockRestore();
    // Nor does the test leave for the address.
    document.addEventListener("click", (e) => e.preventDefault(), { once: true });
    fireEvent.click(within(cell("Link", "Row 1")).getByRole("link"));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("won't rename an option to nothing, or to another's name, and drops a name on Escape", async () => {
    const { rows } = setup({ properties: [PROPS.select], count: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Status" }));
    const menu = screen.getByRole("dialog", { name: "Property Status" });
    const name = within(menu).getByLabelText("Name of option To do");
    for (const [typed, problem] of [["  ", "An option needs a name."], ["Done ", "Another option has this name."], ["x".repeat(201), "An option's name can be at most 200 characters."]]) {
      fireEvent.change(name, { target: { value: typed } });
      leave(name);
      expect(within(menu).getByRole("alert").textContent).toBe(problem);
      // A press outside leaves it open, still saying why.
      fireEvent.pointerDown(document.body);
      expect(within(menu).getByRole("alert")).toBeTruthy();
      // Nor does its own heading close it.
      fireEvent.click(screen.getByRole("button", { name: "Status" }));
      expect(document.activeElement).toBe(name);
    }
    fireEvent.change(name, { target: { value: "Later" } });
    key("Escape", name);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => {});
    expect(rows.queue).toEqual([]);
  });
});

describe("edge cases, one click", () => {
  const stored = (rows: ReturnType<typeof sqliteRows>, id: string) => JSON.parse((rows.db.prepare("SELECT property FROM database_property WHERE id = ?").get(id) as { property: string }).property) as { name: string; version: number; options: Array<{ name: string; color?: string }> };

  it("keeps a renamed option, a chosen colour and a removal made in quick succession", async () => {
    const { rows } = setup({ properties: [{ ...PROPS.select, options: [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }] } as Property], count: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Status" }));
    const menu = screen.getByRole("dialog", { name: "Property Status" });
    const property = within(menu).getByLabelText("Name");
    fireEvent.change(property, { target: { value: "Stage" } });
    leave(property);
    const c = within(menu).getByLabelText("Name of option C");
    fireEvent.change(c, { target: { value: " Closed " } });
    leave(c);
    fireEvent.click(within(menu).getByRole("button", { name: "Colour of B: Blue" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Rose" }));
    // The colours' menu is part of it: neither a press in it nor its Escape closes the property's.
    fireEvent.click(within(menu).getByRole("button", { name: /Colour of A/ }));
    fireEvent.pointerDown(screen.getByRole("menuitemradio", { name: "Violet" }));
    key("Escape", screen.getByRole("menuitemradio", { name: "Violet" }));
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(within(menu).getByRole("button", { name: "Remove option A" }));
    // The others keep the colours they had: C's came from being third.
    await waitFor(() => expect(stored(rows, PROPS.select.id)).toMatchObject({ name: "Stage", version: 4, options: [{ name: "B", color: "rose" }, { name: "Closed", color: "green" }] }));
    expect(screen.getByRole("dialog", { name: "Property Stage" })).toBeTruthy();
  });

  it("saves a name on a press outside, which reaches what it was on", async () => {
    setup({ properties: [PROPS.text, PROPS.number], count: 1 });
    fireEvent.click(await screen.findByRole("button", { name: "Notes" }));
    const name = screen.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Remarks" } });
    press(cell("Cost", "Row 1"), "mouse");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(editor("Cost")).toBeTruthy();
    await screen.findByRole("button", { name: "Remarks" });
  });

  it("draws the open cell however far the table is scrolled, with what was typed", async () => {
    const more = Array.from({ length: 30 }, (_, n) => newProperty(`p_${String(n).padStart(22, "0")}`, `C${n}`, "text"));
    setup({ count: 500, properties: [PROPS.text, ...more] });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Notes, Row 1" }));
    fireEvent.change(editor("Notes"), { target: { value: "half" } });
    fireEvent.scroll(grid(), { target: { scrollTop: 300 * ROW_HEIGHT, scrollLeft: 25 * COLUMN_WIDTH } });
    await waitFor(() => expect(shownRows()).toContain("Row 301"));
    expect(editor("Notes").value).toBe("half");
    key("Escape", editor("Notes"));
    expect(shownRows()).not.toContain("Row 1");
  });

  it("clears a value set aside by a type change with Delete, and with No value in a list", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { count: 1 });
    const aside = { property: PROPS.text, value: "about ten" };
    rows.db.prepare("UPDATE row_values SET unconverted = ? WHERE id = 'r_00001'").run(JSON.stringify({ [PROPS.number.id]: aside, [PROPS.select.id]: aside }));
    render(<Table rows={rows} />);
    await waitFor(() => expect(cell("Cost", "Row 1").querySelector(".kept")).toBeTruthy());
    select(cell("Cost", "Row 1"));
    expect(rows.queue).toEqual([]);
    key("Delete");
    await waitFor(() => expect(cell("Cost", "Row 1").querySelector(".kept")).toBeNull());
    fireEvent.click(cell("Status", "Row 1"));
    fireEvent.click(screen.getByRole("option", { name: "No value" }));
    await waitFor(() => expect(cell("Status", "Row 1").querySelector(".kept")).toBeNull());
  });

  it("opens a cell again though the browser takes the click for a double-click's second", async () => {
    setup({ count: 1 });
    await screen.findByText("Row 1");
    for (const name of ["Notes", "Status"]) {
      fireEvent.click(cell(name, "Row 1"), { detail: 1 });
      key("Escape", editor(name));
      expect(screen.queryByLabelText(`Edit ${name}`)).toBeNull();
      fireEvent.pointerDown(document.body);
      // Another click between them, as on an option, ends the wait for a second one.
      fireEvent.click(document.body, { detail: 1 });
      fireEvent.click(cell(name, "Row 1"), { detail: 2 });
      expect(editor(name)).toBeTruthy();
      key("Escape", editor(name));
    }
  });

  it("doesn't open them again when the row comes back", async () => {
    const { rows } = setup({ count: 2 });
    const goAndReturn = async () => {
      await act(async () => rows.writes.trash("r_00002"));
      await waitFor(() => expect(shownRows()).toEqual(["Row 1"]));
      await act(async () => rows.writes.restore("r_00002"));
      await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Row 2"]));
    };
    fireEvent.click(await screen.findByRole("gridcell", { name: "Notes, Row 2" }));
    await goAndReturn();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(cell("Status", "Row 2"));
    await goAndReturn();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens a date as it is, whatever was typed to open it, and leaves Enter to a word being composed", async () => {
    setup({ count: 1, cells: () => ({ [PROPS.date.id]: "2026-12-24" }) });
    select(await screen.findByRole("gridcell", { name: "Due, Row 1" }));
    key("5");
    expect(editor("Due").value).toBe("2026-12-24");
    key("Escape", editor("Due"));
    fireEvent.click(cell("Notes", "Row 1"));
    fireEvent.change(editor("Notes"), { target: { value: "に" } });
    fireEvent.keyDown(editor("Notes"), { key: "Enter", isComposing: true });
    fireEvent.keyDown(editor("Notes"), { key: "Enter", keyCode: 229 });
    expect(editor("Notes").value).toBe("に");
  });

  it("shows a property renamed elsewhere, unless its name is being changed here, and forgets a removed option's bad name", async () => {
    const { rows } = setup({ properties: [PROPS.select], count: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Status" }));
    const name = () => within(screen.getByRole("dialog")).getByLabelText("Name") as HTMLInputElement;
    const rename = (to: string) => act(async () => rows.databaseWrites.editProperty(PROPS.select.id, (p) => ({ ...p, name: to })));
    await rename("Stage");
    await waitFor(() => expect(name().value).toBe("Stage"));
    fireEvent.change(name(), { target: { value: "Mine" } });
    await rename("Theirs");
    await screen.findByRole("dialog", { name: "Property Theirs" });
    expect(name().value).toBe("Mine");
    const option = screen.getByLabelText("Name of option To do");
    fireEvent.change(option, { target: { value: "" } });
    leave(option);
    fireEvent.click(screen.getByRole("button", { name: "Remove option To do" }));
    await waitFor(() => expect(screen.queryByLabelText("Name of option To do")).toBeNull());
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["Notes", "Status"])("keeps the next %s open, pressed as the row of the one open before left the screen", async (property) => {
    const rows = sqliteRows();
    seedDatabase(rows, {});
    let going = false;
    let pressed = 0;
    // Called as each drawing is on the screen, before what React leaves for after it.
    const onRender = () => {
      if (!going || pressed > 0 || shownRows().length !== 2) return;
      pressed++;
      fireEvent.click(cell(property, "Row 3"));
    };
    render(
      <Profiler id="table" onRender={onRender}>
        <Table rows={rows} editable opened={[]} errors={[]} />
      </Profiler>,
    );
    await screen.findByRole("gridcell", { name: "Notes, Row 1" });
    fireEvent.click(cell(property, "Row 1"));
    expect(editor(property)).toBeTruthy();
    going = true;
    await act(async () => rows.writes.trash("r_00001"));
    await waitFor(() => expect(pressed).toBe(1));
    await act(async () => {});
    expect(screen.getAllByLabelText(/^Edit /)).toEqual([editor(property)]);
    expect(selected()).toBe(`${property}, Row 3`);
  });

  it("closes an open cell and a list when their row goes, and goes on with the arrows from there", async () => {
    const { rows } = setup({ count: 3 });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Notes, Row 2" }));
    await act(async () => rows.writes.trash("r_00002"));
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Row 3"]));
    expect(screen.queryByRole("textbox")).toBeNull();
    key("ArrowUp");
    expect(selected()).toBe("Notes, Row 1");
    fireEvent.click(cell("Status", "Row 3"));
    await act(async () => rows.writes.trash("r_00003"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("edge cases", () => {
  it("shows a viewer on a phone Open and no ×, as everywhere", async () => {
    narrowScreen(true);
    const { opened } = setup({ count: 1 }, false);
    await screen.findByText("Row 1");
    expect(screen.queryByRole("button", { name: /to the trash/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Row 1" }));
    expect(opened).toHaveLength(1);
  });

  it("toggles a checkbox once, however it's pressed", async () => {
    const { rows } = setup({ count: 1, cells: () => ({ [PROPS.checkbox.id]: false }) });
    await screen.findByText("Row 1");
    press(cell("Shipped", "Row 1"), "touch");
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.checkbox.id]: true }));
    // A double-click is one change, not two.
    fireEvent.click(cell("Shipped", "Row 1"), { detail: 1 });
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.checkbox.id]: false }));
    await waitFor(() => expect(within(cell("Shipped", "Row 1")).queryByRole("img", { name: "Checked" })).toBeNull());
    fireEvent.click(cell("Shipped", "Row 1"), { detail: 2 });
    fireEvent.doubleClick(cell("Shipped", "Row 1"));
    await act(async () => {});
    expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.checkbox.id]: false });
    expect(rows.queue.filter((q) => q.table === "row_values")).toHaveLength(2);
  });

  it("opens a cell for a pen as for a finger, and a second tap inside an open cell leaves its editor as it is", async () => {
    setup({ count: 1 });
    await screen.findByText("Row 1");
    press(cell("Notes", "Row 1"), "pen");
    fireEvent.change(editor("Notes"), { target: { value: "half typed" } });
    press(cell("Notes", "Row 1"), "touch");
    expect(editor("Notes").value).toBe("half typed");
  });

  it("narrows the names' column on a phone, to leave room for a column of cells beside it (M1b PR 5)", async () => {
    narrowScreen(true);
    setup({ count: 3 });
    await waitFor(() => expect(shownRows().length).toBe(3));
    const widths = () => [...grid().querySelectorAll<HTMLElement>(".title-cell")].map((c) => c.style.width);
    expect(new Set(widths())).toEqual(new Set([`${PHONE_TITLE_WIDTH}px`]));
    expect(PHONE_TITLE_WIDTH + COLUMN_WIDTH).toBeLessThanOrEqual(375 - 32);
    cleanup();
    narrowScreen(false);
    setup({ count: 3 });
    await waitFor(() => expect(shownRows().length).toBe(3));
    expect(new Set(widths())).toEqual(new Set([`${TITLE_WIDTH}px`]));
  });

  /** Holds each "New row" until `release`, after the row is written and drawn, as a slow device would. */
  function slowRows(rows: ReturnType<typeof setup>["rows"]) {
    const waiting: Array<() => void> = [];
    const add = rows.databaseWrites.addRow;
    rows.databaseWrites.addRow = async (...args) => {
      const id = await add(...args);
      await new Promise<void>((done) => waiting.push(done));
      return id;
    };
    return async () => {
      await waitFor(() => expect(waiting).toHaveLength(1));
      await act(async () => waiting.shift()!());
    };
  }
  const addRow = () => fireEvent.click(screen.getByRole("button", { name: "+ New row" }));
  const spell = (text: string) => [...text].forEach((k) => key(k));

  it("gives what is typed straight after New row to the new row, not to the one that was active", async () => {
    const { rows } = setup({ count: 1 });
    const release = slowRows(rows);
    fireEvent.click((await screen.findByText("Row 1")).closest(".title-cell")!);
    addRow();
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Untitled"]));
    spell("Buf");
    key("Backspace");
    expect(screen.queryByLabelText("Row title")).toBeNull();
    await release();
    const title = screen.getByLabelText("Row title") as HTMLInputElement;
    expect(title.value).toBe("Bu");
    fireEvent.change(title, { target: { value: "Build" } });
    key("Enter", title);
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Build"]));
    // Typing is the table's again.
    expect(selected()).toBe("Build");
  });

  it("names the new row when Enter is pressed before it arrives, once", async () => {
    const { rows } = setup({ count: 1 });
    const release = slowRows(rows);
    await screen.findByText("Row 1");
    addRow();
    // Nothing typed yet, so nothing to enter.
    key("Enter");
    spell("Build");
    key("Enter");
    spell("xyz");
    key("Backspace");
    await release();
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Build"]));
    expect(screen.queryByLabelText("Row title")).toBeNull();
    expect(selected()).toBe("Build");
  });

  it("leaves someone who has gone to another cell there, and still names the row", async () => {
    const { rows } = setup({ count: 1 });
    const release = slowRows(rows);
    await screen.findByText("Row 1");
    addRow();
    spell("Build");
    select(cell("Notes", "Row 1"));
    await release();
    await waitFor(() => expect(shownRows()).toEqual(["Row 1", "Build"]));
    expect(selected()).toBe("Notes, Row 1");
  });

  it("keeps shortcuts and arrows out of a new row's name, and forgets the name when adding fails", async () => {
    const { rows, errors } = setup({ count: 1 });
    const release = slowRows(rows);
    await screen.findByText("Row 1");
    addRow();
    fireEvent.keyDown(grid(), { key: "c", metaKey: true });
    key("Escape");
    await release();
    await waitFor(() => expect(selected()).toBe("Untitled"));
    expect(screen.queryByLabelText("Row title")).toBeNull();
    let fail = () => {};
    rows.databaseWrites.addRow = () => new Promise((_, no) => (fail = () => no(new Error("full"))));
    addRow();
    spell("Lost");
    await act(async () => fail());
    expect(errors).toEqual([new Error("full")]);
    expect(shownRows()).toEqual(["Row 1", "Untitled"]);
    // The table takes keys as usual again.
    key("ArrowDown");
    expect(selected()).toBeDefined();
    key("N");
    expect((screen.getByLabelText("Row title") as HTMLInputElement).value).toBe("N");
  });

  it("shows a value a type change set aside, and one not yet converted, greyed, with why", async () => {
    setup({
      count: 2,
      cells: (i) => (i === 0 ? { [PROPS.number.id]: "12 apples" } : {}),
    });
    await screen.findByText("Row 1");
    const waiting = cell("Cost", "Row 1").querySelector(".kept")!;
    expect(waiting.textContent).toBe("12 apples");
    expect(waiting.getAttribute("title")).toMatch(/Waiting for the server/);
  });

  it("shows a set-aside value until the cell is written, then only the new one", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { count: 1 });
    rows.db.prepare("UPDATE row_values SET unconverted = ? WHERE id = 'r_00001'").run(JSON.stringify({ [PROPS.number.id]: { property: PROPS.text, value: "about ten" } }));
    render(<Table rows={rows} />);
    const kept = await waitFor(() => cell("Cost", "Row 1").querySelector(".kept")!);
    expect(kept.textContent).toBe("about ten");
    expect(kept.getAttribute("title")).toMatch(/Kept from when this was a text property/);
    fireEvent.click(cell("Cost", "Row 1"));
    enter("Cost", "10");
    await waitFor(() => expect(cell("Cost", "Row 1").textContent).toBe("10"));
    expect(cell("Cost", "Row 1").querySelector(".kept")).toBeNull();
  });

  it("clears a cell with Delete, toggles a checkbox with a click and Space, and leaves an empty cell alone", async () => {
    const { rows } = setup({ count: 1, cells: () => ({ [PROPS.text.id]: "x" }) });
    select(await screen.findByRole("gridcell", { name: "Notes, Row 1" }));
    key("Delete");
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({}));
    key("Backspace");
    fireEvent.click(cell("Shipped", "Row 1"));
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.checkbox.id]: true }));
    key(" ");
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.checkbox.id]: false }));
    // Delete on the title column changes nothing: a row's title is renamed, not cleared.
    key("Home");
    key("Delete");
    expect(rows.queue.map((q) => q.props)).toEqual([[PROPS.text.id], [PROPS.checkbox.id], [PROPS.checkbox.id]]);
  });

  it("moves to the first cell on the first arrow key, stays in the table at its edges, and ignores modifier keys", async () => {
    setup({ properties: [PROPS.text], count: 2 });
    await screen.findByText("Row 1");
    key("Enter");
    expect(screen.queryByRole("textbox")).toBeNull();
    key("ArrowUp");
    expect(selected()).toBe("Row 1");
    key("ArrowLeft");
    key("End");
    expect(selected()).toBe("Notes, Row 1");
    key("PageDown");
    expect(selected()).toBe("Notes, Row 2");
    fireEvent.keyDown(grid(), { key: "c", ctrlKey: true });
    fireEvent.keyDown(grid(), { key: "v", metaKey: true });
    expect(screen.queryByRole("textbox")).toBeNull();
    key("F2");
    expect(editor("Notes")).toBeTruthy();
    // Keys inside an editor don't move the table.
    key("ArrowDown", editor("Notes"));
    key("Escape", editor("Notes"));
    expect(selected()).toBe("Notes, Row 2");
  });

  it("shows relations, formulas and rollups as not yet editable, and keeps their type fixed", async () => {
    const formula = { id: "p_formula000000000000000", name: "Total", version: 0, deletedAt: null, type: "formula" } as Property;
    const { rows } = setup({ properties: [formula], count: 1, cells: () => ({ [formula.id]: 3 }) });
    await screen.findByText("Row 1");
    expect(cell("Total", "Row 1").textContent).toBe("—");
    fireEvent.click(cell("Total", "Row 1"));
    expect(screen.queryByLabelText("Edit Total")).toBeNull();
    fireEvent.click(cell("Total", "Row 1"));
    key("Delete");
    fireEvent.click(screen.getByRole("button", { name: "Total" }));
    const menu = await screen.findByRole("dialog", { name: "Property Total" });
    expect((within(menu).getByLabelText("Type") as HTMLSelectElement).disabled).toBe(true);
    expect(within(menu).getByText("Relations, formulas and rollups keep their type.")).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Move left" }).hasAttribute("disabled")).toBe(true);
    expect(within(menu).getByRole("button", { name: "Move right" }).hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rows.queue).toEqual([]);
  });

  it("closes a property menu without writing when nothing changed, and toggles it from its header", async () => {
    const { rows } = setup({ properties: [PROPS.text], count: 0 });
    const header = await screen.findByRole("button", { name: "Notes" });
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    key("Enter", within(screen.getByRole("dialog", { name: "Property Notes" })).getByLabelText("Name"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(header);
    fireEvent.click(header);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(header);
    const menu = screen.getByRole("dialog", { name: "Property Notes" });
    // Choosing the type it already has, or an option it has, changes nothing.
    fireEvent.change(within(menu).getByLabelText("Type"), { target: { value: "text" } });
    fireEvent.click(within(menu).getByRole("button", { name: "Close" }));
    expect(rows.queue).toEqual([]);
    expect(document.activeElement).toBe(grid());
  });

  it("ignores a blank or repeated option name", async () => {
    const { rows } = setup({ properties: [PROPS.select], count: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "Status" }));
    const options = await screen.findByRole("region", { name: "Options" });
    for (const name of ["   ", "Done"]) {
      fireEvent.change(within(options).getByLabelText("New option"), { target: { value: name } });
      fireEvent.click(within(options).getByRole("button", { name: "Add option" }));
      expect((within(options).getByLabelText("New option") as HTMLInputElement).value).toBe("");
    }
    expect(rows.queue).toEqual([]);
  });

  it("keeps a typed date, a long text and an emoji title as typed", async () => {
    const long = "€".repeat(10_000);
    const extra = newProperty("p_more000000000000000000", "More", "text");
    const { rows } = setup({ properties: [PROPS.text, extra], count: 1 });
    fireEvent.click(await screen.findByRole("gridcell", { name: "Notes, Row 1" }));
    enter("Notes", long);
    fireEvent.click(screen.getByRole("rowheader"));
    const title = screen.getByLabelText("Row title");
    fireEvent.change(title, { target: { value: "Été 🌞" } });
    fireEvent.blur(title);
    await waitFor(() => expect(shownRows()).toEqual(["Été 🌞"]));
    expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.text.id]: long });
    // Escape in the title leaves it.
    fireEvent.click(screen.getByRole("rowheader"));
    fireEvent.change(screen.getByLabelText("Row title"), { target: { value: "Nope" } });
    key("Escape", screen.getByLabelText("Row title"));
    await act(async () => {});
    expect(shownRows()).toEqual(["Été 🌞"]);
  });
});
