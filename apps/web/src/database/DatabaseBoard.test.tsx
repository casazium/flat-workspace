// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Property, View } from "@workspace/schema";
import { afterEach, describe, expect, it } from "vitest";
import { CARDS_PER_PAGE, LONG_PRESS } from "./DatabaseBoard.tsx";
import { cellsOf, memoryStorage, PROPS, seedDatabase, sqliteRows, view, Views } from "./testing.tsx";

/**
 * The board (M3 PR 4): a column per option, cards moved by keyboard and by dragging, new cards, and the database's
 * manual order within a column. Writes go through the app's real SQL on node:sqlite.
 */
afterEach(cleanup);

const BOARD = view("v_board", { name: "Board", type: "board" });
function setup({ editable = true, count = 3, board = BOARD, cells = (i: number) => (i === 0 ? {} : { [PROPS.select.id]: i === 1 ? "o_todo" : "o_done" }) as Record<string, unknown>, properties }: { editable?: boolean; count?: number; board?: Omit<View, "databaseId">; cells?: (i: number) => Record<string, unknown>; properties?: Property[] } = {}) {
  const rows = sqliteRows();
  seedDatabase(rows, { count, views: [board], cells, ...(properties === undefined ? {} : { properties }) });
  const opened: string[] = [];
  const errors: unknown[] = [];
  render(<Views rows={rows} editable={editable} opened={opened} errors={errors} storage={memoryStorage()} />);
  return { rows, opened, errors };
}
const column = (name: string) => screen.getByRole("group", { name: new RegExp(`^${name}, `) });
const cards = (name: string) => within(column(name)).queryAllByRole("generic", { name: /./ }).filter((el) => el.classList.contains("card")).map((el) => el.getAttribute("aria-label"));
const card = (title: string) => screen.getByLabelText(title, { selector: ".card" });
const pointer = (type: string, x: number, y: number) => act(() => void window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, pointerType: "touch" })));
/** A touchmove the page could still cancel, as a browser sends one before it scrolls; true if the board cancelled it. */
const touchMoveCancelled = () => {
  const move = new Event("touchmove", { cancelable: true });
  window.dispatchEvent(move);
  return move.defaultPrevented;
};
const rest = () => act(() => new Promise((resolve) => setTimeout(resolve, LONG_PRESS + 30)));
/** Points every drop at the Done column, whose cards are drawn 40 px apart from y = 0. */
function aimAtDone(): () => void {
  within(column("Done"))
    .getAllByRole("generic")
    .filter((el) => el.classList.contains("card"))
    .forEach((el, i) => (el.getBoundingClientRect = () => ({ top: i * 40, bottom: i * 40 + 40, height: 40, left: 0, right: 100, width: 100, x: 0, y: i * 40, toJSON: () => ({}) })));
  const done = column("Done");
  const elementFromPoint = document.elementFromPoint;
  document.elementFromPoint = () => done;
  return () => void (document.elementFromPoint = elementFromPoint);
}

describe("positive, options (decision 0130)", () => {
  it("opens the options after the last column, where a new one becomes a column and a renamed one renames it", async () => {
    setup();
    const button = await screen.findByRole("button", { name: "Edit options" });
    fireEvent.click(button);
    const panel = screen.getByRole("dialog", { name: "Options of Status" });
    const adding = within(panel).getByLabelText("New option");
    expect(document.activeElement).toBe(adding);
    fireEvent.change(adding, { target: { value: "Blocked" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add option" }));
    await screen.findByRole("group", { name: "Blocked, 0 cards" });
    const done = within(panel).getByLabelText("Name of option Done");
    fireEvent.change(done, { target: { value: "Shipped" } });
    fireEvent.keyDown(done, { key: "Enter" });
    await screen.findByRole("group", { name: "Shipped, 1 card" });
    fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("negative, options (decision 0130)", () => {
  it("offers a viewer no options to edit, and stays open on a name that can't be used", async () => {
    setup({ editable: false });
    await screen.findByRole("region", { name: "Board" });
    expect(screen.queryByRole("button", { name: "Edit options" })).toBeNull();
    cleanup();
    const { rows } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Edit options" }));
    const done = screen.getByLabelText("Name of option Done");
    act(() => done.focus());
    fireEvent.change(done, { target: { value: "To do" } });
    fireEvent.pointerDown(document.body);
    expect(screen.getByRole("alert").textContent).toBe("Another option has this name.");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rows.queue).toEqual([]);
  });
});

describe("edge cases, cards (decision 0130)", () => {
  it("shows a worked-out value on a card, and none still empty", async () => {
    const formula = { id: "p_formula000000000000000", name: "Total", version: 0, deletedAt: null, type: "formula" } as Property;
    const relation = { id: "p_rel0000000000000000000", name: "Project", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "d_9" } as Property;
    setup({ properties: [PROPS.select, formula, relation] });
    await screen.findByRole("region", { name: "Board" });
    expect(within(card("Row 1")).getAllByRole("term").map((t) => t.textContent)).toEqual(["Total"]);
    expect(within(card("Row 1")).getByRole("definition").textContent).toBe("Calculating…");
  });
});

describe("positive", () => {
  it("shows a column per option, No value first, with each card's values", async () => {
    setup({ cells: (i) => [{}, { [PROPS.select.id]: "o_todo", [PROPS.number.id]: 12 }, { [PROPS.select.id]: "o_done" }][i]! });
    await screen.findByRole("region", { name: "Board" });
    expect(screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(["No value, 1 card", "To do, 1 card", "Done, 1 card"]);
    expect(cards("No value")).toEqual(["Row 1"]);
    expect(within(card("Row 2")).getAllByRole("term").map((t) => t.textContent)).toEqual(["Cost"]);
    expect(within(card("Row 2")).getByRole("definition").textContent).toBe("12");
    expect(document.getElementById(card("Row 2").getAttribute("aria-describedby")!)?.textContent).toBe("Cost12");
    expect(card("Row 1").getAttribute("aria-describedby")).toBeNull();
    // The value the board groups by isn't repeated on the card.
    expect(within(card("Row 2")).queryByText("Status")).toBeNull();
    // A column is headed by its option in its colour.
    expect(within(screen.getByRole("heading", { name: /^Done/ })).getByText("Done").getAttribute("data-tint")).toBe("blue");
  });

  it("moves a card to the next column with Alt and the arrows, setting its value and its place, and keeps it focused", async () => {
    const { rows } = setup();
    await screen.findByRole("region", { name: "Board" });
    card("Row 2").focus();
    fireEvent.keyDown(card("Row 2"), { key: "ArrowRight", altKey: true });
    await waitFor(() => expect(cards("Done")).toEqual(["Row 3", "Row 2"]));
    expect(cellsOf(rows, "r_00002")).toEqual({ [PROPS.select.id]: "o_done" });
    await waitFor(() => expect(document.activeElement).toBe(card("Row 2")));
    expect(screen.getByText("Moved “Row 2” to Done.")).toBeTruthy();
    // Back to the top of the column it came from, and up within a column.
    fireEvent.keyDown(card("Row 2"), { key: "ArrowUp", altKey: true });
    await waitFor(() => expect(cards("Done")).toEqual(["Row 2", "Row 3"]));
    fireEvent.keyDown(card("Row 2"), { key: "ArrowLeft", altKey: true });
    await waitFor(() => expect(cards("To do")).toEqual(["Row 2"]));
    fireEvent.keyDown(card("Row 2"), { key: "ArrowLeft", altKey: true });
    await waitFor(() => expect(cards("No value")).toEqual(["Row 1", "Row 2"]));
    expect(cellsOf(rows, "r_00002")).toEqual({});
    expect(rows.queue.filter((q) => q.table === "row_values").map((q) => q.props)).toEqual([[PROPS.select.id], [PROPS.select.id], [PROPS.select.id]]);
  });

  it("moves focus between cards with the arrows, and opens one with Enter or a click", async () => {
    const { opened } = setup();
    await screen.findByRole("region", { name: "Board" });
    card("Row 1").focus();
    fireEvent.keyDown(card("Row 1"), { key: "ArrowRight" });
    await waitFor(() => expect(document.activeElement).toBe(card("Row 2")));
    fireEvent.keyDown(card("Row 2"), { key: "ArrowRight" });
    await waitFor(() => expect(document.activeElement).toBe(card("Row 3")));
    fireEvent.keyDown(card("Row 3"), { key: "Enter" });
    fireEvent.pointerDown(card("Row 1"), { button: 0, clientX: 10, clientY: 10 });
    act(() => void window.dispatchEvent(new PointerEvent("pointerup", { clientX: 11, clientY: 11 })));
    expect(opened).toEqual(["r_00003", "r_00001"]);
  });

  it("drags a card to another column and between the cards there", async () => {
    const { rows } = setup({ count: 4, cells: (i) => (i === 0 ? { [PROPS.select.id]: "o_todo" } : { [PROPS.select.id]: "o_done" }) });
    await screen.findByRole("region", { name: "Board" });
    // Done holds Row 2, 3 and 4; each card is 40 px tall from y = 0.
    within(column("Done"))
      .getAllByRole("generic")
      .filter((el) => el.classList.contains("card"))
      .forEach((el, i) => (el.getBoundingClientRect = () => ({ top: i * 40, bottom: i * 40 + 40, height: 40, left: 0, right: 100, width: 100, x: 0, y: i * 40, toJSON: () => ({}) })));
    const done = column("Done");
    const elementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => done;
    try {
      fireEvent.pointerDown(card("Row 1"), { button: 0, clientX: 0, clientY: 0 });
      // Over the second card's top half: before Row 3.
      act(() => void window.dispatchEvent(new PointerEvent("pointermove", { clientX: 300, clientY: 45 })));
      expect(card("Row 1").classList.contains("dragging")).toBe(true);
      expect(column("Done").classList.contains("drop-target")).toBe(true);
      act(() => void window.dispatchEvent(new PointerEvent("pointerup", { clientX: 300, clientY: 45 })));
    } finally {
      document.elementFromPoint = elementFromPoint;
    }
    await waitFor(() => expect(cards("Done")).toEqual(["Row 2", "Row 1", "Row 3", "Row 4"]));
    expect(rows.queue.map((q) => [q.op, q.table, q.id])).toEqual([
      ["PATCH", "page", "r_00001"],
      ["PATCH", "row_values", "r_00001"],
    ]);
  });

  it("lifts a card on a touch screen after a long press, keeps the page from scrolling, and drops it", async () => {
    const { rows, opened } = setup();
    await screen.findByRole("region", { name: "Board" });
    const restore = aimAtDone();
    try {
      fireEvent.pointerDown(card("Row 1"), { button: 0, clientX: 0, clientY: 0, pointerType: "touch" });
      await rest();
      expect(card("Row 1").classList.contains("dragging")).toBe(true);
      expect(touchMoveCancelled()).toBe(true);
      pointer("pointermove", 300, 50);
      pointer("pointerup", 300, 50);
    } finally {
      restore();
    }
    await waitFor(() => expect(cards("Done")).toEqual(["Row 3", "Row 1"]));
    expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.select.id]: "o_done" });
    // Once dropped, touches scroll again.
    expect(touchMoveCancelled()).toBe(false);
    expect(opened).toEqual([]);
  });

  it("opens a card tapped on a touch screen", async () => {
    const { opened, rows } = setup();
    await screen.findByRole("region", { name: "Board" });
    fireEvent.pointerDown(card("Row 2"), { button: 0, clientX: 0, clientY: 0, pointerType: "touch" });
    pointer("pointerup", 1, 1);
    expect(opened).toEqual(["r_00002"]);
    await rest();
    expect(card("Row 2").classList.contains("dragging")).toBe(false);
    expect(rows.queue).toEqual([]);
  });

  it("adds a card to a column with its value, and names it in place", async () => {
    const { rows } = setup();
    await screen.findByRole("region", { name: "Board" });
    fireEvent.click(screen.getByRole("button", { name: "New card in Done" }));
    const title = await screen.findByLabelText("Card title");
    expect(document.activeElement).toBe(title);
    fireEvent.change(title, { target: { value: "Ship it" } });
    fireEvent.keyDown(title, { key: "Enter" });
    await waitFor(() => expect(cards("Done")).toEqual(["Row 3", "Ship it"]));
    const added = rows.queue.find((q) => q.table === "row_values")!;
    expect(cellsOf(rows, added.id)).toEqual({ [PROPS.select.id]: "o_done" });
    await waitFor(() => expect(document.activeElement).toBe(card("Ship it")));
  });
});

describe("negative", () => {
  it("lets a viewer open cards but not move or add them", async () => {
    const { rows, opened } = setup({ editable: false });
    await screen.findByRole("region", { name: "Board" });
    expect(screen.queryByRole("button", { name: /New card/ })).toBeNull();
    card("Row 2").focus();
    fireEvent.keyDown(card("Row 2"), { key: "ArrowRight", altKey: true });
    fireEvent.pointerDown(card("Row 2"), { button: 0, clientX: 0, clientY: 0 });
    act(() => void window.dispatchEvent(new PointerEvent("pointermove", { clientX: 300, clientY: 300 })));
    act(() => void window.dispatchEvent(new PointerEvent("pointerup", { clientX: 300, clientY: 300 })));
    expect(rows.queue).toEqual([]);
    expect(cards("To do")).toEqual(["Row 2"]);
    // A press that moved isn't a click either.
    expect(opened).toEqual([]);
  });

  it("keeps a sorted view's order: a card moves between columns but not within one", async () => {
    const { rows } = setup({ board: view("v_board", { name: "Board", type: "board", sorts: [{ propertyId: "title", direction: "desc" }] }), count: 4, cells: (i) => ({ [PROPS.select.id]: i < 2 ? "o_todo" : "o_done" }) });
    await screen.findByRole("region", { name: "Board" });
    expect(cards("Done")).toEqual(["Row 4", "Row 3"]);
    fireEvent.keyDown(card("Row 3"), { key: "ArrowUp", altKey: true });
    await act(async () => {});
    expect(rows.queue).toEqual([]);
    fireEvent.keyDown(card("Row 3"), { key: "ArrowLeft", altKey: true });
    await waitFor(() => expect(cards("To do")).toEqual(["Row 3", "Row 2", "Row 1"]));
    expect(rows.queue.map((q) => q.table)).toEqual(["row_values"]);
  });

  it("lets a finger that moves at once scroll the board, without moving or opening the card", async () => {
    const { rows, opened } = setup();
    await screen.findByRole("region", { name: "Board" });
    const restore = aimAtDone();
    try {
      fireEvent.pointerDown(card("Row 1"), { button: 0, clientX: 0, clientY: 0, pointerType: "touch" });
      expect(touchMoveCancelled()).toBe(false);
      pointer("pointermove", 0, 40);
      await rest();
      expect(card("Row 1").classList.contains("dragging")).toBe(false);
      pointer("pointermove", 300, 50);
      pointer("pointerup", 300, 50);
    } finally {
      restore();
    }
    await act(async () => {});
    expect(rows.queue).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("drops nothing when the browser takes the pointer", async () => {
    const { rows, opened } = setup();
    await screen.findByRole("region", { name: "Board" });
    const restore = aimAtDone();
    try {
      fireEvent.pointerDown(card("Row 1"), { button: 0, clientX: 0, clientY: 0 });
      pointer("pointermove", 300, 50);
      expect(card("Row 1").classList.contains("dragging")).toBe(true);
      pointer("pointercancel", 300, 50);
      expect(card("Row 1").classList.contains("dragging")).toBe(false);
      pointer("pointerup", 300, 50);
    } finally {
      restore();
    }
    await act(async () => {});
    expect(rows.queue).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("drops nothing outside a column, or a press on a card's buttons", async () => {
    const { rows } = setup();
    await screen.findByRole("region", { name: "Board" });
    const elementFromPoint = document.elementFromPoint;
    document.elementFromPoint = () => document.body;
    try {
      fireEvent.pointerDown(card("Row 2"), { button: 0, clientX: 0, clientY: 0 });
      act(() => void window.dispatchEvent(new PointerEvent("pointermove", { clientX: 500, clientY: 500 })));
      act(() => void window.dispatchEvent(new PointerEvent("pointerup", { clientX: 500, clientY: 500 })));
      fireEvent.pointerDown(card("Row 2"), { button: 2, clientX: 0, clientY: 0 });
    } finally {
      document.elementFromPoint = elementFromPoint;
    }
    expect(rows.queue).toEqual([]);
  });
});

describe("edge cases", () => {
  it("doesn't lift a viewer's card or hold the page on a long press, and opens it on release", async () => {
    const { opened } = setup({ editable: false });
    await screen.findByRole("region", { name: "Board" });
    fireEvent.pointerDown(card("Row 2"), { button: 0, clientX: 0, clientY: 0, pointerType: "touch" });
    await rest();
    expect(card("Row 2").classList.contains("dragging")).toBe(false);
    expect(touchMoveCancelled()).toBe(false);
    pointer("pointerup", 0, 0);
    expect(opened).toEqual(["r_00002"]);
  });

  it("shows a large column a page at a time", async () => {
    setup({ count: CARDS_PER_PAGE + 7, cells: () => ({ [PROPS.select.id]: "o_todo" }) });
    await screen.findByRole("region", { name: "Board" });
    expect(cards("To do")).toHaveLength(CARDS_PER_PAGE);
    expect(column("To do").getAttribute("aria-label")).toBe(`To do, ${CARDS_PER_PAGE + 7} cards`);
    fireEvent.click(screen.getByRole("button", { name: "Show more (7)" }));
    expect(cards("To do")).toHaveLength(CARDS_PER_PAGE + 7);
    expect(screen.queryByRole("button", { name: /Show more/ })).toBeNull();
  });

  it("keeps a card whose option was removed under No value, and says when the select has no options", async () => {
    setup({ cells: () => ({ [PROPS.select.id]: "o_removed" }), properties: [{ ...PROPS.select, options: [] } as Property] });
    await screen.findByRole("region", { name: "Board" });
    expect(screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(["No value, 3 cards"]);
    expect(screen.getByText("This select has no options yet. Each one you add becomes a column.")).toBeTruthy();
  });

  it("stays put at the edges, and leaves a new card untitled on Escape", async () => {
    const { rows } = setup();
    await screen.findByRole("region", { name: "Board" });
    fireEvent.keyDown(card("Row 1"), { key: "ArrowLeft", altKey: true });
    fireEvent.keyDown(card("Row 3"), { key: "ArrowRight", altKey: true });
    fireEvent.keyDown(card("Row 3"), { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(card("Row 1"), { key: "Tab" });
    await act(async () => {});
    expect(rows.queue).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "New card in No value" }));
    fireEvent.keyDown(await screen.findByLabelText("Card title"), { key: "Escape" });
    await waitFor(() => expect(cards("No value")).toEqual(["Row 1", "Untitled"]));
    expect(rows.queue.map((q) => q.table ?? "page")).toEqual(["page", "row_values"]);
  });
});
