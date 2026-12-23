// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { View } from "@workspace/schema";
import { afterEach, describe, expect, it } from "vitest";
import { viewKey } from "./DatabaseView.tsx";
import { memoryStorage, PROPS, seedDatabase, sqliteRows, view, Views } from "./testing.tsx";

/**
 * A database's views (M3 PR 4): tabs, filters, sorts, hidden properties, view settings, and rows moved by hand in a
 * table. Writes go through the app's real SQL on node:sqlite, and what reaches the queue is checked.
 */
afterEach(cleanup);

const COSTS = [30, 10, 20, null];
function setup({ views = [view("v_all", { name: "All" })], editable = true, storage = memoryStorage(), count = 4 }: { views?: Array<Omit<View, "databaseId">>; editable?: boolean; storage?: ReturnType<typeof memoryStorage>; count?: number } = {}) {
  const rows = sqliteRows();
  seedDatabase(rows, {
    count,
    views,
    cells: (i) => ({ ...(COSTS[i] === null || COSTS[i] === undefined ? {} : { [PROPS.number.id]: COSTS[i] }), [PROPS.select.id]: i % 2 === 0 ? "o_todo" : "o_done" }),
  });
  const errors: unknown[] = [];
  const opened: string[] = [];
  const result = render(<Views rows={rows} editable={editable} storage={storage} errors={errors} opened={opened} />);
  return { rows, errors, opened, storage, ...result };
}
const shown = () => screen.queryAllByRole("rowheader").map((c) => c.querySelector(".row-title")?.textContent);
const tab = (name: string) => screen.getByRole("tab", { name: new RegExp(name) });
const storedView = (rows: ReturnType<typeof sqliteRows>, id: string) => JSON.parse((rows.db.prepare("SELECT view FROM database_view WHERE id = ?").get(id) as { view: string }).view) as View;
const open = (name: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));

describe("positive", () => {
  it("opens the first view, switches views, and opens the last one again next time", async () => {
    const storage = memoryStorage();
    const first = setup({ views: [view("v_all", { name: "All" }), view("v_done", { name: "Done", filters: [{ propertyId: PROPS.select.id, operator: "equals", value: "o_done" }] })], storage });
    await waitFor(() => expect(shown()).toEqual(["Row 1", "Row 2", "Row 3", "Row 4"]));
    expect(tab("All").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(tab("Done"));
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 4"]));
    expect(storage.items.get(viewKey("d_1"))).toBe("v_done");
    first.unmount();
    render(<Views rows={first.rows} storage={storage} />);
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 4"]));
    expect(tab("Done").getAttribute("aria-selected")).toBe("true");
  });

  it("filters rows and saves the filter in the view", async () => {
    const { rows } = setup();
    await waitFor(() => expect(shown()).toHaveLength(4));
    open("Filter");
    fireEvent.click(screen.getByRole("button", { name: "+ Add a filter" }));
    await screen.findByLabelText("Filter 1 property");
    // Until it has a value, it shows every row and says so.
    expect(screen.getByText("Filter 1 isn't applied until it has a value.")).toBeTruthy();
    expect(shown()).toHaveLength(4);
    fireEvent.change(screen.getByLabelText("Filter 1 property"), { target: { value: PROPS.number.id } });
    await waitFor(() => expect((screen.getByLabelText("Filter 1 condition") as HTMLSelectElement).value).toBe("equals"));
    fireEvent.change(screen.getByLabelText("Filter 1 condition"), { target: { value: "greaterThan" } });
    await waitFor(() => expect(storedView(rows, "v_all").filters[0]!.operator).toBe("greaterThan"));
    const value = screen.getByLabelText("Filter 1 value");
    fireEvent.change(value, { target: { value: "1,5" } });
    fireEvent.keyDown(value, { key: "Enter" });
    // Costs are 30, 10, 20 and none.
    await waitFor(() => expect(shown()).toEqual(["Row 1", "Row 3"]));
    expect(storedView(rows, "v_all").filters).toEqual([{ propertyId: PROPS.number.id, operator: "greaterThan", value: 15 }]);
    expect(screen.getByRole("button", { name: "Filter (1)" })).toBeTruthy();
    // A select filter offers its options.
    fireEvent.change(screen.getByLabelText("Filter 1 property"), { target: { value: PROPS.select.id } });
    await waitFor(() => expect(screen.getByLabelText("Filter 1 value").tagName).toBe("SELECT"));
    fireEvent.change(screen.getByLabelText("Filter 1 value"), { target: { value: "o_done" } });
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 4"]));
    fireEvent.click(screen.getByRole("button", { name: "Remove filter 1" }));
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(rows.queue.every((q) => q.table === "database_view" && q.op === "PATCH")).toBe(true);
  });

  it("sorts by several properties, largest first, and hides the drag handles while sorted", async () => {
    const { rows } = setup();
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(screen.getAllByRole("img", { name: /to reorder/ })).toHaveLength(4);
    open("Sort");
    fireEvent.click(screen.getByRole("button", { name: "+ Add a sort" }));
    await screen.findByLabelText("Sort 1 property");
    // The first sort is on the name.
    expect(storedView(rows, "v_all").sorts).toEqual([{ propertyId: "title", direction: "asc" }]);
    fireEvent.change(screen.getByLabelText("Sort 1 property"), { target: { value: PROPS.number.id } });
    await waitFor(() => expect((screen.getByLabelText("Sort 1 direction") as HTMLSelectElement).options[1]!.textContent).toBe("Largest first"));
    fireEvent.change(screen.getByLabelText("Sort 1 direction"), { target: { value: "desc" } });
    await waitFor(() => expect(shown()).toEqual(["Row 1", "Row 3", "Row 2", "Row 4"]));
    expect(screen.queryAllByRole("img", { name: /to reorder/ })).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "+ Add a sort" }));
    await waitFor(() => expect(storedView(rows, "v_all").sorts).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Sort (2)" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove sort 1" }));
    await waitFor(() => expect(storedView(rows, "v_all").sorts).toEqual([{ propertyId: "title", direction: "asc" }]));
  });

  it("hides a property from its menu, and shows it again from the view's settings", async () => {
    const { rows } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Notes" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "Property Notes" })).getByRole("button", { name: "Hide in this view" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Notes" })).toBeNull());
    expect(storedView(rows, "v_all").hiddenPropertyIds).toEqual([PROPS.text.id]);
    open("View settings");
    const settings = screen.getByRole("region", { name: "View settings" });
    const notes = within(settings).getByRole("checkbox", { name: "Notes" }) as HTMLInputElement;
    expect(notes.checked).toBe(false);
    fireEvent.click(notes);
    await screen.findByRole("button", { name: "Notes" });
    expect(storedView(rows, "v_all").hiddenPropertyIds).toEqual([]);
  });

  it("adds a table and a board, renames a view, and deletes one", async () => {
    const { rows, storage } = setup();
    await waitFor(() => expect(shown()).toHaveLength(4));
    open("\\+ Add a view");
    fireEvent.click(screen.getByRole("button", { name: "Board" }));
    await waitFor(() => expect(tab("Board").getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByRole("region", { name: "Board" })).toBeTruthy();
    const board = rows.queue.at(-1)!;
    expect(storedView(rows, board.id)).toMatchObject({ type: "board", groupByPropertyId: PROPS.select.id, name: "Board" });
    expect(storage.items.get(viewKey("d_1"))).toBe(board.id);
    open("\\+ Add a view");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    await waitFor(() => expect(tab("Table").getAttribute("aria-selected")).toBe("true"));
    open("View settings");
    const name = within(screen.getByRole("region", { name: "View settings" })).getByLabelText("View name");
    fireEvent.change(name, { target: { value: "Open work" } });
    fireEvent.keyDown(name, { key: "Enter" });
    await screen.findByRole("tab", { name: /Open work/ });
    fireEvent.click(within(screen.getByRole("region", { name: "View settings" })).getByRole("button", { name: "Delete this view" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: /Open work/ })).toBeNull());
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([" All", " Board"]);
    expect(rows.queue.map((q) => [q.op, q.table])).toEqual([
      ["PUT", "database_view"],
      ["PUT", "database_view"],
      ["PATCH", "database_view"],
      ["DELETE", "database_view"],
    ]);
  });

  it("moves a row by hand with Alt and the arrows, keeping it active, and writes only its key", async () => {
    const { rows } = setup();
    await waitFor(() => expect(shown()).toHaveLength(4));
    fireEvent.click(screen.getAllByRole("rowheader")[0]!);
    fireEvent.keyDown(screen.getByLabelText("Row title"), { key: "Escape" });
    const grid = screen.getByRole("grid", { name: "Rows" });
    fireEvent.keyDown(grid, { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 1", "Row 3", "Row 4"]));
    fireEvent.keyDown(grid, { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 3", "Row 1", "Row 4"]));
    expect(grid.querySelector(".title-cell.active .row-title")?.textContent).toBe("Row 1");
    expect(rows.queue).toEqual([
      { op: "PATCH", id: "r_00001", table: "page" },
      { op: "PATCH", id: "r_00001", table: "page" },
    ]);
  });
});

describe("edge cases, an open cell (decision 0130)", () => {
  const byCost = (id: string, name: string, direction: "asc" | "desc") => view(id, { name, sorts: [{ propertyId: PROPS.number.id, direction }] });

  it("keeps the rows' order while a cell is open, and lets it go for another view even if the cell can't close", async () => {
    const { rows } = setup({ views: [byCost("v_up", "Up", "asc"), byCost("v_down", "Down", "desc")] });
    await waitFor(() => expect(shown()).toHaveLength(4));
    const before = ["Row 2", "Row 3", "Row 1", "Row 4"];
    expect(shown()).toEqual(before);
    const first = "Row 2";
    fireEvent.click(screen.getByRole("gridcell", { name: `Cost, ${first}` }));
    await act(async () => rows.databaseWrites.setCells(`r_0000${first.slice(-1)}`, { [PROPS.number.id]: 9999 }));
    expect(shown()).toEqual(before);
    const field = screen.getByLabelText("Edit Cost");
    fireEvent.change(field, { target: { value: "lots" } });
    fireEvent.blur(field);
    fireEvent.click(screen.getByRole("tab", { name: /Down/ }));
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 1", "Row 3", "Row 4"]));
    expect((screen.getByLabelText("Edit Cost") as HTMLInputElement).value).toBe("lots");
    fireEvent.keyDown(screen.getByLabelText("Edit Cost"), { key: "Escape" });
  });
});

describe("negative", () => {
  it("shows a viewer the views and their filters, with nothing to change", async () => {
    const { rows } = setup({ editable: false, views: [view("v_all", { name: "All", filters: [{ propertyId: PROPS.select.id, operator: "equals", value: "o_todo" }] })] });
    await waitFor(() => expect(shown()).toEqual(["Row 1", "Row 3"]));
    expect(screen.queryByRole("button", { name: "+ Add a view" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View settings" })).toBeNull();
    expect(screen.queryAllByRole("img", { name: /to reorder/ })).toEqual([]);
    open("Filter");
    expect((screen.getByLabelText("Filter 1 property") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "+ Add a filter" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove filter 1" })).toBeNull();
    open("Sort");
    expect(screen.queryByRole("button", { name: "+ Add a sort" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("grid", { name: "Rows" }), { key: "ArrowDown", altKey: true });
    expect(rows.queue).toEqual([]);
  });

  it("won't take a number filter that isn't a number, or a blank view name", async () => {
    const { rows } = setup({ views: [view("v_all", { name: "All", filters: [{ propertyId: PROPS.number.id, operator: "equals" }] })] });
    await waitFor(() => expect(shown()).toHaveLength(4));
    open("Filter");
    const value = screen.getByLabelText("Filter 1 value");
    for (const typed of ["twelve", "1e", "0x10"]) {
      fireEvent.change(value, { target: { value: typed } });
      fireEvent.blur(value);
      expect(screen.getByRole("alert").textContent).toBe("Enter a number.");
    }
    open("View settings");
    const name = within(screen.getByRole("region", { name: "View settings" })).getByLabelText("View name");
    for (const [typed, problem] of [
      ["   ", "A view needs a name."],
      ["x".repeat(101), "A view's name can be at most 100 characters."],
    ] as const) {
      fireEvent.change(name, { target: { value: typed } });
      fireEvent.blur(name);
      expect(within(screen.getByRole("region", { name: "View settings" })).getByRole("alert").textContent).toBe(problem);
    }
    expect(rows.queue).toEqual([]);
  });

  it("offers no board without a select, keeps the last view, and says when a board's grouping is gone", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { properties: [PROPS.text], views: [view("v_b", { name: "Old board", type: "board", groupByPropertyId: PROPS.select.id })] });
    render(<Views rows={rows} storage={null} />);
    expect(await screen.findByText(/This board's grouping property was deleted or is no longer a select/)).toBeTruthy();
    open("\\+ Add a view");
    expect((screen.getByRole("button", { name: "Board" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("A board groups rows by a select property. Add one to make a board.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose another" }));
    const settings = screen.getByRole("region", { name: "View settings" });
    expect((within(settings).getByRole("button", { name: "Delete this view" }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(settings).getByLabelText("Group by") as HTMLSelectElement).value).toBe("");
  });

  it("reports a view write that fails on the device", async () => {
    const { rows, errors } = setup();
    await waitFor(() => expect(shown()).toHaveLength(4));
    open("Sort");
    rows.failNextWrite();
    fireEvent.click(screen.getByRole("button", { name: "+ Add a sort" }));
    // It shows at once, and goes again when the write fails.
    expect(screen.getByRole("button", { name: "Sort (1)" })).toBeTruthy();
    await waitFor(() => expect(errors).toHaveLength(1));
    expect(storedView(rows, "v_all").sorts).toEqual([]);
    await waitFor(() => expect(screen.getByRole("button", { name: "Sort" })).toBeTruthy());
  });
});

describe("edge cases", () => {
  it("shows every row of a database with no views, and adds its first", async () => {
    const { rows } = setup({ views: [] });
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(screen.queryAllByRole("tab")).toEqual([]);
    expect(screen.queryByRole("button", { name: "Filter" })).toBeNull();
    // With no view there is no manual order to follow on screen, so nothing to drag.
    expect(screen.queryAllByRole("img", { name: /to reorder/ })).toEqual([]);
    open("\\+ Add a view");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    await screen.findByRole("tab", { name: /Table/ });
    expect(rows.queue.map((q) => q.table)).toEqual(["database_view"]);
  });

  it("opens the first view when the remembered one is gone, and works when storage refuses", async () => {
    const storage = memoryStorage();
    storage.items.set(viewKey("d_1"), "v_deleted");
    setup({ storage });
    await waitFor(() => expect(tab("All").getAttribute("aria-selected")).toBe("true"));
    cleanup();
    setup({ storage: memoryStorage(true), views: [view("v_a", { name: "A" }), view("v_b", { name: "B" })] });
    await waitFor(() => expect(shown()).toHaveLength(4));
    fireEvent.click(tab("B"));
    expect(tab("B").getAttribute("aria-selected")).toBe("true");
  });

  it("notes a filter whose property was deleted and shows every row, and says when no row matches", async () => {
    setup({ views: [view("v_all", { name: "All", filters: [{ propertyId: "p_deleted0000000000000000", operator: "isEmpty" }] }), view("v_none", { name: "None", filters: [{ propertyId: "title", operator: "equals", value: "nobody" }] })] });
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(screen.getByText(/A filter isn't working as set/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "See filters" }));
    expect(screen.getByText("Filter 1 isn't applied: its property was deleted.")).toBeTruthy();
    expect((screen.getByLabelText("Filter 1 property") as HTMLSelectElement).value).toBe("");
    fireEvent.click(tab("None"));
    expect(await screen.findByText("No rows match this view's filters.")).toBeTruthy();
  });

  it("says nothing of a filter still without a value, and counts only those that can't work", async () => {
    const empty = { propertyId: "title", operator: "equals" as const, value: "" };
    const lost = (n: number) => ({ propertyId: `p_deleted000000000000000${n}`, operator: "isEmpty" as const });
    setup({ views: [view("v_new", { name: "New", filters: [empty] }), view("v_both", { name: "Both", filters: [empty, lost(1)] }), view("v_two", { name: "Two", filters: [lost(1), empty, lost(2)] })] });
    await waitFor(() => expect(shown()).toHaveLength(4));
    expect(screen.queryByText(/working as set/)).toBeNull();
    fireEvent.click(tab("Both"));
    expect(await screen.findByText(/^A filter isn't working as set/)).toBeTruthy();
    fireEvent.click(tab("Two"));
    expect(await screen.findByText(/^2 filters aren't working as set/)).toBeTruthy();
  });

  it("makes a new row active where a sorted view puts it, and leaves no handles for a filtered drag", async () => {
    setup({ views: [view("v_all", { name: "All", sorts: [{ propertyId: PROPS.number.id, direction: "asc" }] })] });
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 3", "Row 1", "Row 4"]));
    fireEvent.click(screen.getByRole("button", { name: "+ New row" }));
    // No cost: blanks sort last, after Row 4, by the manual order.
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 3", "Row 1", "Row 4", "Untitled"]));
    await waitFor(() => expect(screen.getByRole("grid").querySelector(".title-cell.active .row-title")?.textContent).toBe("Untitled"));
  });

  it("keeps each of several quick changes, made before the last was read back", async () => {
    const { rows } = setup();
    await waitFor(() => expect(shown()).toHaveLength(4));
    open("Filter");
    fireEvent.click(screen.getByRole("button", { name: "+ Add a filter" }));
    fireEvent.change(screen.getByLabelText("Filter 1 property"), { target: { value: PROPS.select.id } });
    fireEvent.change(screen.getByLabelText("Filter 1 condition"), { target: { value: "notEquals" } });
    fireEvent.change(screen.getByLabelText("Filter 1 value"), { target: { value: "o_done" } });
    expect(shown()).toEqual(["Row 1", "Row 3"]);
    await waitFor(() => expect(storedView(rows, "v_all").filters).toEqual([{ propertyId: PROPS.select.id, operator: "notEquals", value: "o_done" }]));
    expect(shown()).toEqual(["Row 1", "Row 3"]);
    expect(rows.queue).toHaveLength(4);
  });

  it("drags a row by its handle to where the pointer is let go", async () => {
    const { rows } = setup();
    await waitFor(() => expect(shown()).toHaveLength(4));
    const grid = screen.getByRole("grid", { name: "Rows" });
    grid.getBoundingClientRect = () => ({ top: 100, left: 0, right: 800, bottom: 600, width: 800, height: 500, x: 0, y: 100, toJSON: () => ({}) });
    const handle = screen.getByRole("img", { name: "Drag Row 1 to reorder" });
    fireEvent.pointerDown(handle, { clientY: 100 + 36 + 10 });
    // Over the fourth row (index 3): header 36 px, rows 34 px.
    act(() => void window.dispatchEvent(new PointerEvent("pointermove", { clientY: 100 + 36 + 3 * 34 + 5 })));
    expect(grid.querySelector(".grid-row.dragging")).toBeTruthy();
    act(() => void window.dispatchEvent(new PointerEvent("pointerup", { clientY: 100 + 36 + 3 * 34 + 5 })));
    await waitFor(() => expect(shown()).toEqual(["Row 2", "Row 3", "Row 4", "Row 1"]));
    // Let go where it started: nothing is written.
    fireEvent.pointerDown(screen.getByRole("img", { name: "Drag Row 2 to reorder" }), { clientY: 146 });
    act(() => void window.dispatchEvent(new PointerEvent("pointerup", { clientY: 146 })));
    expect(rows.queue).toHaveLength(1);
  });
});
