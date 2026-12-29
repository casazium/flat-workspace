// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Property, View } from "@workspace/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { numbers } from "./cells.ts";
import { DEFAULT_VIEWPORT, HEADER_HEIGHT, PHONE_TOTALS_HEIGHT, ROW_HEIGHT, TOTALS_HEIGHT } from "./grid.ts";
import { cellsOf, PROPS, seedDatabase, sqliteRows, Table, view, Views } from "./testing.tsx";
import * as totals from "./totals.ts";

/**
 * Totals under a table's columns (decision 0172): choosing one, what is saved, what follows a filter and an edit, and how
 * the line sits with the rows. Writes go through the app's real SQL on node:sqlite.
 */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const [COST, NOTES, DONE] = [PROPS.number.id, PROPS.text.id, PROPS.checkbox.id];
type Seed = Parameters<typeof seedDatabase>[1];
function setup(over: Partial<View> = {}, { editable = true, more = [], ...seed }: Seed & { editable?: boolean; more?: Array<Omit<View, "databaseId">> } = {}) {
  const rows = sqliteRows();
  seedDatabase(rows, { views: [view("v_all", { name: "All", ...over }), ...more], cells: (i) => ({ [COST]: (i + 1) * 1_000, [DONE]: i === 0 }), ...seed });
  const errors: unknown[] = [];
  const shown = render(<Views rows={rows} editable={editable} errors={errors} />);
  return { rows, errors, ...shown };
}
type Rows = ReturnType<typeof sqliteRows>;
const grid = () => screen.getByRole("grid", { name: "Rows" });
const ready = () => screen.findByText("Row 1");
const line = () => grid().querySelector<HTMLElement>(".grid-totals");
const under = (column: string) => line()?.querySelector<HTMLElement>(`[data-total="${column}"]`)?.textContent ?? null;
const figure = (column: string) => within(line()!.querySelector<HTMLElement>(`[data-total="${column}"]`)!).getByRole("button");
const stored = (rows: Rows, id = "v_all") => (JSON.parse((rows.db.prepare("SELECT view FROM database_view WHERE id = ?").get(id) as { view: string }).view) as View).columnTotals;
const saves = (rows: Rows) => rows.queue.filter((q) => q.table === "database_view").map((q) => q.props);
const arrives = (rows: Rows, over: Partial<View>, id = "v_all") =>
  act(() => {
    const now = rows.db.prepare("SELECT * FROM database_view WHERE id = ?").get(id) as { id: string; view: string };
    rows.put("database_view", { ...now, view: JSON.stringify({ ...(JSON.parse(now.view) as View), ...over }) });
  });
const setCells = (rows: Rows, id: string, cells: Record<string, unknown>) =>
  act(() => {
    const now = rows.db.prepare("SELECT * FROM row_values WHERE id = ?").get(id) as { id: string };
    rows.put("row_values", { ...now, cells: JSON.stringify(cells) });
  });
const heading = (name: string) => within(grid()).getByRole("button", { name });
const choose = (kind: string) => fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: kind }));

describe("positive", () => {
  it("adds a total from a column's settings, saves only that, and the line then offers one to every column", async () => {
    const { rows, errors } = setup();
    await ready();
    expect(line()).toBeNull();
    expect(grid().getAttribute("aria-rowcount")).toBe("4");
    fireEvent.click(heading("Cost"));
    const total = within(screen.getByRole("dialog", { name: "Property Cost" })).getByLabelText<HTMLSelectElement>("Total");
    expect([...total.options].map((o) => o.text)).toEqual(["None", "Sum", "Average", "Lowest", "Highest", "Filled in", "Empty"]);
    fireEvent.change(total, { target: { value: "sum" } });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    expect(total.value).toBe("sum");
    await waitFor(() => expect(stored(rows)).toEqual({ [COST]: "sum" }));
    expect(saves(rows)).toEqual([[`total:${COST}`]]);
    expect([under("title"), under(NOTES)]).toEqual(["Add total", "Add total"]);
    expect([grid().getAttribute("aria-rowcount"), line()!.getAttribute("aria-rowindex")]).toEqual(["5", "5"]);
    // From the line itself, by its menu.
    fireEvent.click(figure("title"));
    choose("Number of rows");
    await waitFor(() => expect(under("title")).toBe("3 rows"));
    fireEvent.click(figure(DONE));
    choose("Checked");
    await waitFor(() => expect(under(DONE)).toBe("Checked 1"));
    await waitFor(() => expect(stored(rows)).toEqual({ [COST]: "sum", title: "rows", [DONE]: "checked" }));
    expect(errors).toEqual([]);
  });

  it("keeps up with an edit here, an edit elsewhere, and a row that goes", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum", title: "rows" } });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    fireEvent.click(grid().querySelector(`[data-cell="r_00001 ${COST}"]`)!);
    const field = screen.getByLabelText("Edit Cost");
    fireEvent.change(field, { target: { value: "1500.5" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_500.5)}`));
    expect(cellsOf(rows, "r_00001")[COST]).toBe(1_500.5);
    await setCells(rows, "r_00002", { [COST]: 0.25 });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(4_500.75)}`));
    await act(() => rows.writes.trash("r_00003"));
    await waitFor(() => expect([under(COST), under("title")]).toEqual([`Sum ${numbers.cell(1_500.75)}`, "2 rows"]));
  });

  it("follows the view's filter, and says how many rows that leaves whether or not a count was chosen", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    expect(under("title")).toBe("Add total");
    await arrives(rows, { filters: [{ propertyId: COST, operator: "greaterThan", value: 1_000 }] });
    await waitFor(() => expect([under("title"), under(COST)]).toEqual(["2 of 3 rows", `Sum ${numbers.cell(5_000)}`]));
    await arrives(rows, { filters: [] });
    await waitFor(() => expect([under("title"), under(COST)]).toEqual(["Add total", `Sum ${numbers.cell(6_000)}`]));
  });

  it("is each view's own, and takes one away with None, the line with the last", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "highest" } }, { more: [view("v_two", { name: "Two" })] });
    await waitFor(() => expect(under(COST)).toBe(`Highest ${numbers.cell(3_000)}`));
    fireEvent.click(screen.getByRole("tab", { name: "Two" }));
    expect(line()).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    await waitFor(() => expect(under(COST)).toBe(`Highest ${numbers.cell(3_000)}`));
    fireEvent.click(figure(COST));
    choose("None");
    await waitFor(() => expect(line()).toBeNull());
    await waitFor(() => expect(stored(rows)).toBeUndefined());
  });

  it("says each figure with its column to a screen reader, and whole over its menu", async () => {
    setup({ columnTotals: { [COST]: "average", title: "rows" } });
    await waitFor(() => expect(figure(COST).getAttribute("aria-label")).toBe(`Average of Cost, ${numbers.average(2_000)}`));
    expect([figure("title").getAttribute("aria-label"), figure(NOTES).getAttribute("aria-label")]).toEqual(["3 rows", "Add a total to Notes"]);
    fireEvent.click(figure(COST));
    expect(within(screen.getByRole("menu")).getByRole("group", { name: `Average ${numbers.average(2_000)}` })).toBeTruthy();
    expect(within(screen.getByRole("menu")).getByRole("menuitemradio", { checked: true }).textContent).toBe("Average");
  });
});

describe("negative", () => {
  it("lets someone who can only view choose for themselves, in that view, saving nothing", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum" } }, { editable: false, more: [view("v_two", { name: "Two" })] });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    fireEvent.click(heading("Cost"));
    fireEvent.change(within(screen.getByRole("dialog", { name: "Column Cost" })).getByLabelText("Total"), { target: { value: "lowest" } });
    await waitFor(() => expect(under(COST)).toBe(`Lowest ${numbers.cell(1_000)}`));
    fireEvent.click(figure(NOTES));
    choose("Empty");
    await waitFor(() => expect(under(NOTES)).toBe("Empty 3"));
    fireEvent.click(screen.getByRole("tab", { name: "Two" }));
    expect(line()).toBeNull();
    expect([stored(rows), rows.queue]).toEqual([{ [COST]: "sum" }, []]);
  });

  it("gives a key on a total or a heading to that button, not to the selected cell", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    fireEvent.click(grid().querySelector(`[data-cell="r_00001 ${COST}"]`)!);
    fireEvent.keyDown(screen.getByLabelText("Edit Cost"), { key: "Escape" });
    expect(grid().querySelector(".cell.active")).not.toBeNull();
    for (const button of [figure(COST), heading("Cost"), within(grid()).getByRole("button", { name: "Open Row 1" })]) {
      act(() => button.focus());
      for (const key of ["Enter", " ", "Delete", "Backspace", "7", "F2"]) {
        // Not prevented, so the browser goes on to press the button.
        expect([key, fireEvent.keyDown(button, { key })]).toEqual([key, true]);
        expect(screen.queryByLabelText("Edit Cost")).toBeNull();
      }
    }
    // Nor one in a total's menu, which an arrow opens.
    act(() => figure(COST).focus());
    fireEvent.keyDown(figure(COST), { key: "ArrowDown" });
    const item = within(screen.getByRole("menu")).getByRole("menuitemradio", { name: "Highest" });
    expect(document.activeElement).not.toBe(grid());
    for (const key of ["Enter", "7", "Delete", "Backspace"]) expect([key, fireEvent.keyDown(item, { key })]).toEqual([key, true]);
    fireEvent.keyDown(item, { key: "ArrowDown" });
    expect(document.activeElement).not.toBe(grid());
    fireEvent.keyDown(item, { key: "Escape" });
    expect(screen.queryByLabelText("Edit Cost")).toBeNull();
    expect(cellsOf(rows, "r_00001")[COST]).toBe(1_000);
    // An arrow goes back to the rows, and what is typed next to the cell there.
    act(() => heading("Cost").focus());
    expect(fireEvent.keyDown(heading("Cost"), { key: "ArrowDown" })).toBe(false);
    expect(document.activeElement).toBe(grid());
    fireEvent.keyDown(grid(), { key: "Enter" });
    expect(screen.getByLabelText("Edit Cost")).toBeTruthy();
  });

  it("draws no line for a total it doesn't know, of a hidden or deleted column, or that no longer fits, and keeps it", async () => {
    for (const over of [{ columnTotals: { [COST]: "median" } }, { columnTotals: { [COST]: "sum" }, hiddenPropertyIds: [COST] }, { columnTotals: { [NOTES]: "sum" } }] as Partial<View>[]) {
      const { rows } = setup(over);
      await ready();
      expect(line()).toBeNull();
      expect(stored(rows)).toEqual(over.columnTotals);
      cleanup();
    }
    const { rows } = setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(line()).not.toBeNull());
    const now = rows.db.prepare("SELECT * FROM database_property WHERE id = ?").get(COST) as { id: string };
    await act(() => rows.put("database_property", { ...now, property: JSON.stringify({ ...PROPS.number, deletedAt: "2026-12-27T00:00:00.000Z" }) }));
    await waitFor(() => expect(line()).toBeNull());
    await act(() => rows.put("database_property", { ...now, property: JSON.stringify(PROPS.number) }));
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
  });

  it("keeps a refused value that is open when a total's menu is closed with Escape", async () => {
    setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    fireEvent.click(grid().querySelector(`[data-cell="r_00001 ${COST}"]`)!);
    fireEvent.change(screen.getByLabelText("Edit Cost"), { target: { value: "abc" } });
    fireEvent.keyDown(screen.getByLabelText("Edit Cost"), { key: "Enter" });
    fireEvent.click(figure(COST));
    fireEvent.keyDown(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: "Sum" }), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>("Edit Cost").value).toBe("abc");
  });

  it("calls rows filtered only for a filter that applies", async () => {
    const works = { propertyId: COST, operator: "greaterThan", value: 0 };
    const none = [
      { propertyId: COST, operator: "greaterThan" },
      { propertyId: `p_${"gone".padEnd(22, "0")}`, operator: "isEmpty" },
      { propertyId: DONE, operator: "greaterThan", value: 1 },
    ];
    for (const filter of none) {
      setup({ columnTotals: { title: "rows" }, filters: [filter] as View["filters"] });
      await waitFor(() => expect(under("title")).toBe("3 rows"));
      cleanup();
    }
    setup({ columnTotals: { title: "rows" }, filters: [...none, works] as View["filters"] });
    await waitFor(() => expect(under("title")).toBe("3 of 3 rows"));
  });

  it("doesn't call rows filtered for a filter that hides none yet, and has no line without a view", async () => {
    setup({ columnTotals: { title: "rows" }, filters: [{ propertyId: COST, operator: "greaterThan" }] });
    await waitFor(() => expect(under("title")).toBe("3 rows"));
    cleanup();
    const rows = sqliteRows();
    seedDatabase(rows);
    render(<Table rows={rows} />);
    await ready();
    fireEvent.click(heading("Cost"));
    expect(within(screen.getByRole("dialog", { name: "Property Cost" })).queryByLabelText("Total")).toBeNull();
  });

  it("shows the choice as it was when it can't be saved, and says so", async () => {
    const { rows, errors } = setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    vi.spyOn(rows.databaseWrites, "editView").mockRejectedValue(new Error("the database is closed"));
    fireEvent.click(figure(COST));
    choose("Highest");
    await waitFor(() => expect(errors).toHaveLength(1));
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
  });
});

describe("edge cases", () => {
  it("leaves its height out of the rows in sight, so the last row is reached above it", async () => {
    setup({ columnTotals: { [COST]: "sum" } }, { count: 60 });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(1_830_000)}`));
    // More rows than are drawn at once.
    expect(screen.queryByText("Row 60")).toBeNull();
    const inner = grid().querySelector<HTMLElement>(".grid-inner")!;
    expect(inner.style.height).toBe(`${HEADER_HEIGHT + 60 * ROW_HEIGHT + TOTALS_HEIGHT}px`);
    // It stands after a space as tall as the rows, and stays there as the table's last row.
    expect((line()!.previousElementSibling as HTMLElement).style.height).toBe(`${60 * ROW_HEIGHT}px`);
    expect(line()!.getAttribute("aria-rowindex")).toBe("62");
    fireEvent.click(screen.getByText("Row 1"));
    fireEvent.keyDown(screen.getByLabelText("Row title"), { key: "Escape" });
    for (let i = 0; i < 8; i++) fireEvent.keyDown(grid(), { key: "PageDown" });
    expect(await screen.findByText("Row 60")).toBeTruthy();
    expect(grid().scrollTop).toBe(60 * ROW_HEIGHT - (DEFAULT_VIEWPORT.height - HEADER_HEIGHT - TOTALS_HEIGHT));
  });

  it("scrolls what takes the keyboard clear of the line, only while there is one", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(line()).not.toBeNull());
    expect(grid().style.scrollPaddingBottom).toBe(`${TOTALS_HEIGHT}px`);
    await arrives(rows, { columnTotals: {} });
    await waitFor(() => expect(line()).toBeNull());
    expect(grid().style.scrollPaddingBottom).toBe("");
  });

  it("leaves the keyboard with the table when the last total goes, and where it was otherwise", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(line()).not.toBeNull());
    act(() => figure(COST).focus());
    fireEvent.click(figure(COST));
    choose("None");
    await waitFor(() => expect(line()).toBeNull());
    expect(document.activeElement).toBe(grid());
    await waitFor(() => expect(stored(rows)).toBeUndefined());
    await arrives(rows, { columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(line()).not.toBeNull());
    const tab = screen.getByRole("tab", { name: "All" });
    act(() => tab.focus());
    await arrives(rows, { columnTotals: {} });
    await waitFor(() => expect(line()).toBeNull());
    expect(document.activeElement).toBe(tab);
  });

  it("never shows a figure under another's name, or beside a row count that isn't its own, while the next is worked out", async () => {
    const real = totals.figureOf;
    const seen: string[] = [];
    vi.spyOn(totals, "figureOf").mockImplementation((...a) => {
      // What the person sees while a figure is being worked out.
      seen.push(`${under("title")} | ${under(COST)}`);
      return real(...a);
    });
    const { rows } = setup({ columnTotals: { title: "rows", [COST]: "sum" } });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(6_000)}`));
    seen.length = 0;
    await arrives(rows, { filters: [{ propertyId: COST, operator: "greaterThan", value: 1_000 }] });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(5_000)}`));
    expect(new Set(seen)).toEqual(new Set([`3 rows | Sum ${numbers.cell(6_000)}`]));
    seen.length = 0;
    fireEvent.click(figure(COST));
    choose("Highest");
    await waitFor(() => expect(under(COST)).toBe(`Highest ${numbers.cell(3_000)}`));
    expect(new Set(seen)).toEqual(new Set(["2 of 3 rows | Highest "]));
  });

  it("drags a row no lower than the last in sight, not behind the totals", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum" } }, { count: 100 });
    await waitFor(() => expect(line()).not.toBeNull());
    Object.defineProperty(grid(), "clientHeight", { value: 400, configurable: true });
    fireEvent.pointerDown(screen.getByRole("img", { name: "Drag Row 1 to reorder" }), { pointerId: 1, clientY: 50 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 395 });
    const last = Math.floor((400 - TOTALS_HEIGHT - 1 - HEADER_HEIGHT) / ROW_HEIGHT);
    expect(grid().querySelector(".drop-target")!.getAttribute("aria-rowindex")).toBe(String(last + 2));
    fireEvent.pointerUp(window, { pointerId: 1, clientY: 395 });
    await waitFor(() => expect(rows.queue.length).toBeGreaterThan(0));
  });

  it("works a figure out again only when the rows or the choices change, not for a press or a scroll", async () => {
    const worked = vi.spyOn(totals, "figureOf");
    const { rows } = setup({ columnTotals: { [COST]: "sum" } }, { count: 100 });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(5_050_000)}`));
    worked.mockClear();
    fireEvent.pointerDown(grid().querySelector(`[data-cell="r_00002 ${NOTES}"]`)!);
    fireEvent.pointerUp(window);
    grid().scrollTop = 900;
    fireEvent.scroll(grid());
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(worked).not.toHaveBeenCalled();
    await setCells(rows, "r_00001", { [COST]: 0 });
    await waitFor(() => expect(under(COST)).toBe(`Sum ${numbers.cell(5_049_000)}`));
    expect(worked).toHaveBeenCalled();
  });

  it("stands under a table without rows, and is a finger's height on a phone, where the names' heading can't be pressed", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    const { rows } = setup({ columnTotals: { [COST]: "sum" } }, { count: 0 });
    await waitFor(() => expect(under(COST)).toBe("Sum 0"));
    expect(line()!.style.height).toBe(`${PHONE_TOTALS_HEIGHT}px`);
    expect(within(grid()).queryByRole("button", { name: "Name" })).toBeNull();
    fireEvent.click(figure("title"));
    choose("Number of rows");
    await waitFor(() => expect(under("title")).toBe("0 rows"));
    await waitFor(() => expect(stored(rows)).toEqual({ [COST]: "sum", title: "rows" }));
  });

  it("chosen twice in a row before the first is read back, keeps both, and one of someone else's", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "sum" } });
    await waitFor(() => expect(line()).not.toBeNull());
    fireEvent.click(figure(NOTES));
    choose("Empty");
    fireEvent.click(figure(DONE));
    choose("Not checked");
    await waitFor(() => expect(stored(rows)).toEqual({ [COST]: "sum", [NOTES]: "empty", [DONE]: "unchecked" }));
    await arrives(rows, { columnTotals: { ...stored(rows), title: "rows" } });
    await waitFor(() => expect([under("title"), under(NOTES), under(DONE)]).toEqual(["3 rows", "Empty 3", "Not checked 2"]));
  });

  it("fits a column to its total when that is the longest thing in it", async () => {
    const { rows } = setup({ columnTotals: { [COST]: "average" } }, { cells: () => ({ [COST]: 1 }) });
    await waitFor(() => expect(under(COST)).toBe("Average 1"));
    fireEvent.click(heading("Cost"));
    const panel = screen.getByRole("dialog", { name: "Property Cost" });
    // Without a canvas, a letter counts for 8 pixels: "Average 1" is longer than Cost and 1, and "Average 16,777,215" more so.
    await act(() => rows.put("row_values", { ...(rows.db.prepare("SELECT * FROM row_values WHERE id = 'r_00001'").get() as { id: string }), cells: JSON.stringify({ [COST]: 50_331_643 }) }));
    const longest = `Average ${numbers.average(16_777_215)}`;
    await waitFor(() => expect(under(COST)).toBe(longest));
    fireEvent.click(within(panel).getByRole("button", { name: "Fit to values" }));
    await waitFor(() => expect(Number.parseInt(line()!.querySelector<HTMLElement>(`[data-total="${COST}"]`)!.style.width, 10)).toBe(longest.length * 8 + 18));
  });

  it("says what a formula's cells say when it can't be worked out, and doesn't add 0", async () => {
    const formula = { id: `p_${"formula".padEnd(22, "0")}`, name: "Worked", type: "formula", version: 0, deletedAt: null } as Property;
    setup({ columnTotals: { [formula.id]: "sum" } }, { properties: [PROPS.number, formula] });
    await waitFor(() => expect(under(formula.id)).toMatch(/^Sum \D+$/));
    expect(under(formula.id)).toBe(`Sum ${grid().querySelector(`[data-cell="r_00001 ${formula.id}"]`)!.textContent}`);
  });
});

describe("positive: numbers on the right", () => {
  it("marks a number column's heading, cells and total, and no other column's", async () => {
    setup({ columnTotals: { [COST]: "sum" } });
    await ready();
    const marked = (selector: string) => grid().querySelector(selector)!.classList.contains("right");
    for (const [column, is] of [[COST, true], [NOTES, false], [DONE, false]] as const) expect([`[data-heading="${column}"]`, `[data-cell="r_00001 ${column}"]`, `[data-total="${column}"]`].map(marked)).toEqual([is, is, is]);
  });
  it("edge case: marks a cell being edited, so its field keeps the cell's own layout", async () => {
    setup();
    await ready();
    const cell = () => grid().querySelector(`[data-cell="r_00001 ${COST}"]`)!;
    fireEvent.click(cell());
    expect([...cell().classList]).toEqual(expect.arrayContaining(["right", "editing", "active"]));
    fireEvent.keyDown(screen.getByLabelText("Edit Cost"), { key: "Escape" });
    expect(cell().classList.contains("editing")).toBe(false);
  });
});
