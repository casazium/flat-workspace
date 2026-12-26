// @vitest-environment happy-dom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { View } from "@workspace/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newProperty } from "../rows/databases.ts";
import { COLUMN_WIDTH, DEFAULT_VIEWPORT, PHONE_TITLE_WIDTH, TITLE_WIDTH } from "./grid.ts";
import { cellsOf, PROPS, seedDatabase, sqliteRows, Table, view, Views } from "./testing.tsx";
import { SAVE_WIDTHS_MS, SETTLE_MS } from "./viewEdits.ts";
import { MAX_WIDTH, MIN_TITLE_WIDTH, MIN_WIDTH, WIDTH_STEP } from "./widths.ts";

/**
 * Widening a database's columns (decision 0161): by dragging, fitting, the column's menu and the keyboard; what is saved,
 * when and how often; and what someone who can only view may do. Writes go through the app's real SQL on node:sqlite.
 */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOTES = PROPS.text.id;
const LONG = "Call back about the lease before Friday";
type Seed = Parameters<typeof seedDatabase>[1];
function setup(over: Partial<View> = {}, { editable = true, more = [], ...seed }: Seed & { editable?: boolean; more?: Array<Omit<View, "databaseId">> } = {}) {
  const rows = sqliteRows();
  seedDatabase(rows, { views: [view("v_all", { name: "All", ...over }), ...more], cells: (i) => (i === 0 ? { [NOTES]: LONG } : {}), ...seed });
  const errors: unknown[] = [];
  const shown = render(<Views rows={rows} editable={editable} errors={errors} />);
  return { rows, errors, ...shown };
}
type Rows = ReturnType<typeof sqliteRows>;
const grid = () => screen.getByRole("grid", { name: "Rows" });
const ready = () => screen.findByText("Row 1");
const heading = (column: string) => grid().querySelector<HTMLElement>(`[data-heading="${column}"]`)!;
const width = (column: string) => Number.parseInt(heading(column).style.width, 10);
const edge = (column: string) => grid().querySelector<HTMLElement>(`[data-edge="${column}"]`)!;
const stored = (rows: Rows, id = "v_all") => (JSON.parse((rows.db.prepare("SELECT view FROM database_view WHERE id = ?").get(id) as { view: string }).view) as View).columnWidths;
const saves = (rows: Rows) => rows.queue.filter((q) => q.table === "database_view").map((q) => [q.id, q.props]);
/** Someone else's change to a view arriving. */
const arrives = (rows: Rows, over: Partial<View>, id = "v_all") =>
  act(() => {
    const now = rows.db.prepare("SELECT * FROM database_view WHERE id = ?").get(id) as { id: string; view: string };
    rows.put("database_view", { ...now, view: JSON.stringify({ ...(JSON.parse(now.view) as View), ...over }) });
  });
let at = 10_000;
function down(column: string, x: number, init: Record<string, unknown> = {}, later = 10_000) {
  const event = createEvent.pointerDown(edge(column), { pointerId: 1, button: 0, clientX: x, ...init });
  Object.defineProperty(event, "timeStamp", { value: (at += later) });
  fireEvent(edge(column), event);
}
const move = (x: number, pointerId = 1) => fireEvent.pointerMove(window, { pointerId, clientX: x });
const up = (x: number, pointerId = 1) => fireEvent.pointerUp(window, { pointerId, clientX: x });
const drag = (column: string, by: number) => {
  down(column, 500);
  move(500 + by / 2);
  move(500 + by);
  up(500 + by);
};
const menu = async (button: string) => {
  fireEvent.click(within(grid()).getByRole("button", { name: button }));
  return screen.findByRole("dialog");
};
const press = (name: string, times = 1) => {
  for (let i = 0; i < times; i++) fireEvent.click(screen.getByRole("button", { name }));
};
const enabled = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-disabled") !== "true";
const selectCell = (name: string) => {
  fireEvent.click(screen.getByRole("gridcell", { name }));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
};
const arrow = (key: "ArrowLeft" | "ArrowRight", init: object = { shiftKey: true, altKey: true }) => fireEvent.keyDown(grid(), { key, ...init });
const phone = () => vi.spyOn(window, "matchMedia").mockImplementation((q) => ({ matches: q.includes("max-width"), addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);

describe("positive", () => {
  it("draws the widths a view holds, and places what follows them", async () => {
    setup({ columnWidths: { [NOTES]: 400, title: 320 } });
    await ready();
    expect([width("title"), width(NOTES), width(PROPS.number.id)]).toEqual([320, 400, COLUMN_WIDTH]);
    expect(screen.getByRole("gridcell", { name: "Notes, Row 1" }).style.width).toBe("400px");
    // The whole table's width counts each column at its own; the last 32 are the + column's.
    const others = Object.keys(PROPS).length - 1;
    expect(Number.parseInt((grid().firstElementChild as HTMLElement).style.width, 10)).toBeGreaterThanOrEqual(320 + 400 + others * COLUMN_WIDTH);
  });

  it("widens a column with the pointer, and saves once, when it's let go", async () => {
    const { rows } = setup();
    await ready();
    down(NOTES, 500);
    move(560);
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 60);
    move(620);
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 120);
    expect(rows.queue).toEqual([]);
    up(620);
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 120);
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: COLUMN_WIDTH + 120 }));
    expect(saves(rows)).toEqual([["v_all", [`width:${NOTES}`]]]);
    // Its menu wasn't opened by it.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("widens the names' column, and narrows both", async () => {
    const { rows } = setup();
    await ready();
    drag("title", 100);
    drag(NOTES, -50);
    expect([width("title"), width(NOTES)]).toEqual([TITLE_WIDTH + 100, COLUMN_WIDTH - 50]);
    await waitFor(() => expect(stored(rows)).toEqual({ title: TITLE_WIDTH + 100, [NOTES]: COLUMN_WIDTH - 50 }));
    expect(saves(rows)).toEqual([["v_all", ["width:title"]], ["v_all", [`width:${NOTES}`]]]);
  });

  it("fits a column to its longest value on two quick presses of its edge, and from its menu", async () => {
    const { rows } = setup();
    await ready();
    down(NOTES, 500);
    up(500);
    down(NOTES, 500, {}, 200);
    up(500);
    // Without a canvas, a letter counts for 8 pixels.
    const fit = LONG.length * 8 + 18;
    expect(width(NOTES)).toBe(fit);
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: fit }));
    // A column of nothing fits its name.
    await menu("Cost");
    press("Fit to values");
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: fit, [PROPS.number.id]: MIN_WIDTH }));
    expect(saves(rows)).toHaveLength(2);
  });

  it("sets a width from the column's menu, saying what it is, and saves repeated presses once", async () => {
    const { rows } = setup();
    await ready();
    const panel = await menu("Notes");
    vi.useFakeTimers();
    expect(within(panel).getByText(`${COLUMN_WIDTH} px`)).toBeTruthy();
    expect(enabled("Reset")).toBe(false);
    press("Wider", 3);
    press("Narrower");
    expect(within(panel).getByText(`${COLUMN_WIDTH + 2 * WIDTH_STEP} px`)).toBeTruthy();
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 2 * WIDTH_STEP);
    act(() => vi.advanceTimersByTime(SAVE_WIDTHS_MS - 1));
    expect(rows.queue).toEqual([]);
    act(() => vi.advanceTimersByTime(1));
    vi.useRealTimers();
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: COLUMN_WIDTH + 2 * WIDTH_STEP }));
    expect(saves(rows)).toHaveLength(1);
    press("Reset");
    expect(width(NOTES)).toBe(COLUMN_WIDTH);
    await waitFor(() => expect(stored(rows)).toBeUndefined());
    expect(enabled("Reset")).toBe(false);
  });

  it("gives the names' column a menu with its width alone", async () => {
    const { rows } = setup();
    await ready();
    const panel = await menu("Name");
    expect(panel.getAttribute("aria-label")).toBe("Column Name");
    expect(within(panel).getAllByRole("button").map((b) => b.textContent)).toEqual(["Narrower", "Wider", "Fit to values", "Reset", "Close"]);
    // The keyboard is in it, and goes back to the table after.
    expect(document.activeElement?.textContent).toBe("Narrower");
    press("Wider");
    expect(width("title")).toBe(TITLE_WIDTH + WIDTH_STEP);
    press("Close");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(stored(rows)).toEqual({ title: TITLE_WIDTH + WIDTH_STEP }), { timeout: 3_000 });
  });

  it("changes the selected cell's column with Shift+Alt and an arrow", async () => {
    const { rows } = setup();
    await ready();
    selectCell("Notes, Row 1");
    vi.useFakeTimers();
    arrow("ArrowRight");
    arrow("ArrowRight");
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 2 * WIDTH_STEP);
    arrow("ArrowLeft");
    expect(width(NOTES)).toBe(COLUMN_WIDTH + WIDTH_STEP);
    // Without Shift it is the browser's Back, not a width.
    arrow("ArrowRight", { altKey: true });
    expect(width(NOTES)).toBe(COLUMN_WIDTH + WIDTH_STEP);
    selectCell("Notes, Row 1");
    // The selection hasn't moved; an arrow alone moves it, to the names, whose column is then the one.
    arrow("ArrowLeft", {});
    arrow("ArrowRight");
    expect([width("title"), width(NOTES)]).toEqual([TITLE_WIDTH + WIDTH_STEP, COLUMN_WIDTH + WIDTH_STEP]);
    act(() => vi.advanceTimersByTime(SAVE_WIDTHS_MS));
    vi.useRealTimers();
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: COLUMN_WIDTH + WIDTH_STEP, title: TITLE_WIDTH + WIDTH_STEP }));
    expect(saves(rows)).toHaveLength(1);
  });

  it("shows a width someone else set as it arrives, and keeps their other changes when one is made here", async () => {
    const { rows } = setup();
    await ready();
    drag(NOTES, 100);
    // Theirs, made from the view as it was before: another column, and a hidden property.
    arrives(rows, { columnWidths: { ...stored(rows), [PROPS.number.id]: 90 }, hiddenPropertyIds: [PROPS.url.id] });
    await waitFor(() => expect(width(PROPS.number.id)).toBe(90));
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 100);
    expect(within(grid()).queryByRole("columnheader", { name: "Link" })).toBeNull();
    drag("title", 40);
    await waitFor(() => expect(stored(rows)).toMatchObject({ title: TITLE_WIDTH + 40, [PROPS.number.id]: 90 }));
  });

  it("says a cut-off value whole when the pointer is over it, and no longer once it shows", async () => {
    setup();
    await ready();
    const cell = screen.getByRole("gridcell", { name: "Notes, Row 1" });
    const cut = vi.spyOn(cell, "scrollWidth", "get").mockReturnValue(400);
    vi.spyOn(cell, "clientWidth", "get").mockReturnValue(COLUMN_WIDTH);
    fireEvent.mouseOver(cell);
    expect(cell.title).toBe(LONG);
    cut.mockReturnValue(COLUMN_WIDTH);
    fireEvent.mouseOver(cell);
    expect(cell.hasAttribute("title")).toBe(false);
  });
});

describe("negative", () => {
  it("puts a column back on Escape, or when the browser takes the press away, and saves nothing", async () => {
    const { rows } = setup();
    await ready();
    for (const stop of [() => fireEvent.keyDown(window, { key: "Escape" }), () => fireEvent.pointerCancel(window, { pointerId: 1 })]) {
      down(NOTES, 500);
      move(700);
      expect(width(NOTES)).toBe(COLUMN_WIDTH + 200);
      expect(grid().className).toContain("resizing");
      stop();
      expect(width(NOTES)).toBe(COLUMN_WIDTH);
      expect(grid().className).not.toContain("resizing");
      // What follows is nobody's drag.
      move(800);
      up(800);
      expect(width(NOTES)).toBe(COLUMN_WIDTH);
    }
    await act(async () => {});
    expect(rows.queue).toEqual([]);
  });

  it("follows only the finger that began it, with the main button, and only one column at a time", async () => {
    const { rows } = setup();
    await ready();
    down(NOTES, 500, { button: 2 });
    move(600);
    expect(width(NOTES)).toBe(COLUMN_WIDTH);
    down(NOTES, 500);
    down(PROPS.number.id, 700, { pointerId: 2 });
    move(900, 2);
    up(900, 2);
    fireEvent.pointerCancel(window, { pointerId: 2 });
    expect([width(NOTES), width(PROPS.number.id)]).toEqual([COLUMN_WIDTH, COLUMN_WIDTH]);
    move(530);
    up(530);
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 30);
    await waitFor(() => expect(saves(rows)).toEqual([["v_all", [`width:${NOTES}`]]]));
  });

  it("lets someone who can only view widen for themselves, in that view, saving nothing", async () => {
    const { rows, unmount } = setup({}, { editable: false, more: [view("v_two", { name: "Two" })] });
    await ready();
    drag(NOTES, 150);
    const panel = await menu("Notes");
    // Nothing of the property's own to change.
    expect(within(panel).getAllByRole("button").map((b) => b.textContent)).toEqual(["Narrower", "Wider", "Fit to values", "Reset", "Close"]);
    expect(within(panel).queryByRole("textbox")).toBeNull();
    press("Wider");
    press("Close");
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 150 + WIDTH_STEP);
    fireEvent.click(screen.getByRole("tab", { name: /Two/ }));
    await waitFor(() => expect(width(NOTES)).toBe(COLUMN_WIDTH));
    fireEvent.click(screen.getByRole("tab", { name: /All/ }));
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 150 + WIDTH_STEP);
    // Leaving the page forgets it.
    unmount();
    await new Promise((r) => setTimeout(r, SAVE_WIDTHS_MS + 50));
    expect(rows.queue).toEqual([]);
    render(<Views rows={rows} editable={false} />);
    await ready();
    expect(width(NOTES)).toBe(COLUMN_WIDTH);
  });

  it("puts a column back, and says so, when the device can't write it", async () => {
    const { rows, errors } = setup();
    await ready();
    rows.failNextWrite();
    drag(NOTES, 100);
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 100);
    await waitFor(() => expect(errors).toHaveLength(1));
    await waitFor(() => expect(width(NOTES)).toBe(COLUMN_WIDTH));
    expect(rows.queue).toEqual([]);
    // The next one is saved.
    drag(NOTES, 60);
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: COLUMN_WIDTH + 60 }));
  });

  it("gives a table without a view no edges to drag, and no menu for the names", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, {});
    render(<Table rows={rows} />);
    await ready();
    expect(grid().querySelector("[data-edge]")).toBeNull();
    expect(within(grid()).queryByRole("button", { name: "Name" })).toBeNull();
    selectCell("Notes, Row 1");
    arrow("ArrowRight");
    expect(width(NOTES)).toBe(COLUMN_WIDTH);
  });
});

describe("edge cases", () => {
  it("stops at the bounds, in a drag, the menu and the keys, and saves no width that didn't change", async () => {
    const { rows } = setup();
    await ready();
    drag(NOTES, 5_000);
    drag(PROPS.number.id, -5_000);
    drag("title", -5_000);
    expect([width(NOTES), width(PROPS.number.id), width("title")]).toEqual([MAX_WIDTH, MIN_WIDTH, MIN_TITLE_WIDTH]);
    await waitFor(() => expect(saves(rows)).toHaveLength(3));
    await menu("Notes");
    expect([enabled("Wider"), enabled("Narrower")]).toEqual([false, true]);
    press("Wider");
    press("Close");
    selectCell("Cost, Row 1");
    arrow("ArrowLeft");
    drag(NOTES, 40);
    await new Promise((r) => setTimeout(r, SAVE_WIDTHS_MS + 50));
    expect(saves(rows)).toHaveLength(3);
  });

  it("does nothing for a press that doesn't move, or that comes back to where it began", async () => {
    const { rows } = setup();
    await ready();
    down(NOTES, 500);
    up(500);
    down(NOTES, 500);
    move(640);
    up(500);
    // Two presses with a drag between them aren't a double-click.
    down(NOTES, 500, {}, 100);
    up(500);
    expect(width(NOTES)).toBe(COLUMN_WIDTH);
    await act(async () => {});
    expect(rows.queue).toEqual([]);
  });

  it("never draws the names wider than leaves room beside them, and saves what is drawn", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
    const { rows } = setup({ columnWidths: { title: 700 } });
    await ready();
    expect(width("title")).toBe(380);
    // The pointer has nothing to pull past that; letting go there keeps the width the view holds.
    drag("title", 200);
    expect(width("title")).toBe(380);
    await act(async () => {});
    expect(rows.queue).toEqual([]);
    drag("title", -100);
    await waitFor(() => expect(stored(rows)).toEqual({ title: 280 }));
  });

  it("leaves the names as they are on a phone, and sets the others from their menus", async () => {
    phone();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
    const { rows } = setup({ columnWidths: { title: 600, [NOTES]: 700 } });
    await ready();
    expect([width("title"), width(NOTES)]).toEqual([PHONE_TITLE_WIDTH, 390 - PHONE_TITLE_WIDTH]);
    expect(within(grid()).queryByRole("button", { name: "Name" })).toBeNull();
    expect(edge("title")).toBeNull();
    await menu("Notes");
    expect(enabled("Wider")).toBe(false);
    press("Narrower");
    expect(width(NOTES)).toBe(390 - PHONE_TITLE_WIDTH - WIDTH_STEP);
    await waitFor(() => expect(stored(rows)).toEqual({ title: 600, [NOTES]: 390 - PHONE_TITLE_WIDTH - WIDTH_STEP }), { timeout: 3_000 });
  });

  it("saves what the keys changed when the view is left before they are, and when the page is", async () => {
    const { rows, unmount } = setup({}, { more: [view("v_two", { name: "Two" })] });
    // Well before it would be saved anyway.
    const atOnce = { timeout: SAVE_WIDTHS_MS / 3 };
    await ready();
    selectCell("Notes, Row 1");
    arrow("ArrowRight");
    fireEvent.click(screen.getByRole("tab", { name: /Two/ }));
    await waitFor(() => expect(saves(rows)).toEqual([["v_all", [`width:${NOTES}`]]]), atOnce);
    expect(stored(rows, "v_two")).toBeUndefined();
    selectCell("Notes, Row 1");
    arrow("ArrowRight");
    fireEvent(window, new Event("pagehide"));
    await waitFor(() => expect(stored(rows, "v_two")).toEqual({ [NOTES]: COLUMN_WIDTH + WIDTH_STEP }), atOnce);
    // A phone may stop the page once it's hidden, with nothing more said.
    arrow("ArrowRight");
    fireEvent(document, new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 50));
    expect(saves(rows)).toHaveLength(2);
    const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(stored(rows, "v_two")).toEqual({ [NOTES]: COLUMN_WIDTH + 2 * WIDTH_STEP }), atOnce);
    seen.mockRestore();
    arrow("ArrowRight");
    unmount();
    await waitFor(() => expect(stored(rows, "v_two")).toEqual({ [NOTES]: COLUMN_WIDTH + 3 * WIDTH_STEP }), atOnce);
    expect(saves(rows)).toHaveLength(4);
  });

  it("ends a drag when its column goes, or the table does, and saves nothing", async () => {
    const { rows, unmount } = setup();
    await ready();
    down(NOTES, 500);
    move(600);
    arrives(rows, { hiddenPropertyIds: [NOTES] });
    await waitFor(() => expect(heading(NOTES)).toBeNull());
    up(620);
    down(PROPS.number.id, 500);
    move(600);
    unmount();
    up(620);
    await act(async () => {});
    expect(rows.queue).toEqual([]);
  });

  it("keeps an open cell's typing through a drag, and a column's changes through someone else's", async () => {
    const { rows } = setup();
    await ready();
    fireEvent.click(screen.getByRole("gridcell", { name: "Notes, Row 2" }));
    fireEvent.change(screen.getByLabelText("Edit Notes"), { target: { value: "half" } });
    down(NOTES, 500);
    move(600);
    // The column narrowed elsewhere while it's held: the hand has it.
    arrives(rows, { columnWidths: { [NOTES]: 70 } });
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 100);
    up(600);
    expect((screen.getByLabelText("Edit Notes") as HTMLInputElement).value).toBe("half");
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: COLUMN_WIDTH + 100 }));
    fireEvent.keyDown(screen.getByLabelText("Edit Notes"), { key: "Enter" });
    await waitFor(() => expect(cellsOf(rows, "r_00002")).toEqual({ [NOTES]: "half" }));
  });

  it("takes on a width someone else sets after one made here has been written", async () => {
    const { rows } = setup();
    await ready();
    drag(NOTES, 100);
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: COLUMN_WIDTH + 100 }));
    await act(async () => {});
    arrives(rows, { columnWidths: { [NOTES]: 70 } });
    await waitFor(() => expect(width(NOTES)).toBe(70), { timeout: SETTLE_MS / 2 });
  });

  it("shows someone else's changes that arrive with one made here, and theirs to the same column soon after", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { views: [view("v_all", { name: "All" })] });
    // Theirs lands between this one's write and the table reading it, so what is read never holds this one's width.
    let theirs = false;
    rows.onChange(() => {
      if (theirs || rows.queue.length === 0) return;
      theirs = true;
      const now = rows.db.prepare("SELECT * FROM database_view WHERE id = 'v_all'").get() as { id: string; view: string };
      rows.put("database_view", { ...now, view: JSON.stringify({ ...(JSON.parse(now.view) as View), columnWidths: { [NOTES]: 70, title: 300 } }) });
    });
    render(<Views rows={rows} />);
    await ready();
    drag(NOTES, 100);
    await waitFor(() => expect(width("title")).toBe(300), { timeout: SETTLE_MS / 2 });
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 100);
    await waitFor(() => expect(width(NOTES)).toBe(70), { timeout: SETTLE_MS + 1_000 });
  });

  it("scrolls the table under a drag held at its right edge, and the column grows with it", async () => {
    setup();
    await ready();
    vi.spyOn(grid(), "getBoundingClientRect").mockReturnValue({ right: 600, left: 0, top: 0, bottom: 400, width: 600, height: 400 } as DOMRect);
    down(NOTES, 500);
    move(590);
    const before = width(NOTES);
    await waitFor(() => expect(grid().scrollLeft).toBeGreaterThan(30));
    expect(width(NOTES)).toBeGreaterThan(before);
    // Back from the edge, it stops.
    move(540);
    const left = grid().scrollLeft;
    await new Promise((r) => setTimeout(r, 80));
    expect(grid().scrollLeft).toBe(left);
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 40 + left);
    up(540);
  });

  it("narrows a column by what the hand moved, though the table scrolls back as it gets shorter", async () => {
    const { rows } = setup();
    await ready();
    // As a browser does: never scrolled past the end of what's left.
    const el = grid();
    let left = 0;
    const most = () => Math.max(0, Number.parseInt((el.firstElementChild as HTMLElement).style.width, 10) - 600);
    Object.defineProperty(el, "scrollLeft", { get: () => (left = Math.min(left, most())), set: (to: number) => void (left = Math.min(to, most())) });
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ right: 600, left: 0, top: 0, bottom: 400, width: 600, height: 400 } as DOMRect);
    act(() => void (el.scrollLeft = 1e6));
    fireEvent.scroll(el);
    const last = PROPS.url.id;
    await waitFor(() => expect(edge(last)).not.toBeNull());
    down(last, 550);
    const end = el.scrollLeft;
    for (let x = 549; x >= 510; x--) move(x);
    expect(el.scrollLeft).toBe(end - 40);
    expect(width(last)).toBe(COLUMN_WIDTH - 40);
    up(510);
    await waitFor(() => expect(stored(rows)).toEqual({ [last]: COLUMN_WIDTH - 40 }));
    // Widened there, it grows by the hand and by the table's scrolling, to its most.
    down(last, 550);
    move(590);
    await waitFor(() => expect(width(last)).toBeGreaterThan(COLUMN_WIDTH + 40));
    fireEvent.keyDown(window, { key: "Escape" });
  });

  it("doesn't scroll for a column being narrowed from beside the table's edge", async () => {
    setup();
    await ready();
    vi.spyOn(grid(), "getBoundingClientRect").mockReturnValue({ right: 600, left: 0, top: 0, bottom: 400, width: 600, height: 400 } as DOMRect);
    down(NOTES, 595);
    move(585);
    await new Promise((r) => setTimeout(r, 100));
    expect([width(NOTES), grid().scrollLeft]).toEqual([COLUMN_WIDTH - 10, 0]);
    up(585);
  });

  it("fits on two presses of a hand that isn't quite still, and widens nothing by it", async () => {
    const { rows } = setup();
    await ready();
    down(NOTES, 500);
    move(503);
    expect(width(NOTES)).toBe(COLUMN_WIDTH);
    up(502);
    down(NOTES, 502, {}, 150);
    up(502);
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: LONG.length * 8 + 18 }));
    expect(saves(rows)).toHaveLength(1);
    // One pixel further is a drag, of all it moved.
    down(NOTES, 500);
    move(504);
    expect(width(NOTES)).toBe(LONG.length * 8 + 18 + 4);
    // And back to where it began, which it can still reach.
    move(501);
    expect(width(NOTES)).toBe(LONG.length * 8 + 18 + 1);
    fireEvent.keyDown(window, { key: "Escape" });
  });

  it("ends a drag whose release was never heard where the mouse was last seen held", async () => {
    const { rows } = setup();
    await ready();
    down(NOTES, 500, { pointerType: "mouse", buttons: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 550 });
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: "mouse", buttons: 0, clientX: 900 });
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 50);
    await waitFor(() => expect(stored(rows)).toEqual({ [NOTES]: COLUMN_WIDTH + 50 }));
    fireEvent.pointerMove(window, { pointerId: 1, pointerType: "mouse", buttons: 0, clientX: 950 });
    expect(width(NOTES)).toBe(COLUMN_WIDTH + 50);
  });

  it("shows the view's own widths to a viewer given leave to edit it", async () => {
    const { rows, rerender } = setup({ columnWidths: { [NOTES]: 90 } }, { editable: false });
    await ready();
    drag(NOTES, 150);
    expect(width(NOTES)).toBe(240);
    rerender(<Views rows={rows} editable />);
    await waitFor(() => expect(width(NOTES)).toBe(90));
    await act(async () => {});
    expect(rows.queue).toEqual([]);
  });

  it("finds the columns in view by their own widths, and brings a far one in by the keyboard", async () => {
    const many = Array.from({ length: 30 }, (_, i) => newProperty(`p_${String(i).padStart(22, "0")}`, `Col ${i}`, "text"));
    setup({ columnWidths: Object.fromEntries(many.map((p) => [p.id, MAX_WIDTH])) }, { properties: many });
    await ready();
    expect(DEFAULT_VIEWPORT.width).toBeLessThan(TITLE_WIDTH + 2 * MAX_WIDTH);
    expect(heading(many[29]!.id)).toBeNull();
    selectCell("Col 0, Row 1");
    for (let i = 0; i < 29; i++) arrow("ArrowRight", {});
    await waitFor(() => expect(heading(many[29]!.id)).not.toBeNull());
    expect(heading(many[0]!.id)).toBeNull();
    expect(grid().scrollLeft).toBeGreaterThanOrEqual(30 * MAX_WIDTH + TITLE_WIDTH - DEFAULT_VIEWPORT.width);
    expect(grid().scrollLeft).toBeLessThanOrEqual(29 * MAX_WIDTH);
  });
});
