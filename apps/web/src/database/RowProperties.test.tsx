// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Property } from "@workspace/schema";
import { afterEach, describe, expect, it } from "vitest";
import { cellsOf, PROPS, Properties, seedDatabase, sqliteRows } from "./testing.tsx";

/** A row's properties above its page (M3 PR 3): shown and edited as in the table. */
afterEach(cleanup);

function setup(seed: Parameters<typeof seedDatabase>[1] = {}, editable = true, rowId = "r_00001") {
  const rows = sqliteRows();
  seedDatabase(rows, { count: 1, ...seed });
  const errors: unknown[] = [];
  render(<Properties rows={rows} rowId={rowId} editable={editable} errors={errors} />);
  return { rows, errors };
}
const list = () => document.querySelector("dl.row-properties")!;

describe("positive", () => {
  it("lists every live property with its value, and edits one", async () => {
    const { rows } = setup({ cells: () => ({ [PROPS.select.id]: "o_todo" }) });
    await screen.findByText("Status");
    expect([...list().querySelectorAll("dt")].map((d) => d.textContent)).toEqual(Object.values(PROPS).map((p) => p.name));
    expect(screen.getByRole("button", { name: "Status: change" }).textContent).toBe("To do");
    fireEvent.click(screen.getByRole("button", { name: "Notes: change" }));
    const field = screen.getByLabelText("Edit Notes");
    fireEvent.change(field, { target: { value: "Call Ada" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Notes: change" }).textContent).toBe("Call Ada"));
    expect(rows.queue).toEqual([{ op: "PATCH", id: "r_00001", table: "row_values", props: [PROPS.text.id] }]);
  });

  it("toggles a checkbox with one click", async () => {
    const { rows } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Shipped: change" }));
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.checkbox.id]: true }));
    fireEvent.click(screen.getByRole("button", { name: "Shipped: change" }));
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.checkbox.id]: false }));
  });
});

describe("positive, lists (decision 0130)", () => {
  it("chooses an option and a person from a list, giving the keyboard back to the value", async () => {
    const { rows } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Status: change" }), { detail: 1 });
    fireEvent.click(screen.getByRole("option", { name: "Done" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Status: change" })));
    fireEvent.click(screen.getByRole("button", { name: "Owner: change" }));
    const field = screen.getByLabelText("Edit Owner");
    fireEvent.change(field, { target: { value: "lin" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(cellsOf(rows, "r_00001")).toEqual({ [PROPS.select.id]: "o_done", [PROPS.person.id]: "u_lin" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Owner: change" }));
  });
});

describe("negative, lists (decision 0130)", () => {
  it("writes nothing for a value opened and left, or for the second click of a double-click", async () => {
    const { rows } = setup();
    const shipped = await screen.findByRole("button", { name: "Shipped: change" });
    fireEvent.click(shipped, { detail: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Notes: change" }));
    fireEvent.keyDown(screen.getByLabelText("Edit Notes"), { key: "Enter" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Notes: change" }));
    fireEvent.click(screen.getByRole("button", { name: "Status: change" }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).toBeNull();
    // A press elsewhere keeps the keyboard where it went.
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Status: change" }));
    expect(rows.queue).toEqual([]);
  });

  it("keeps a value that can't be saved open when another property is clicked", async () => {
    const { rows } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Cost: change" }));
    fireEvent.change(screen.getByLabelText("Edit Cost"), { target: { value: "twelve" } });
    fireEvent.blur(screen.getByLabelText("Edit Cost"));
    fireEvent.click(screen.getByRole("button", { name: "Notes: change" }));
    fireEvent.click(screen.getByRole("button", { name: "Shipped: change" }));
    expect((screen.getByLabelText("Edit Cost") as HTMLInputElement).value).toBe("twelve");
    expect(document.activeElement).toBe(screen.getByLabelText("Edit Cost"));
    expect(screen.queryByLabelText("Edit Notes")).toBeNull();
    expect(rows.queue).toEqual([]);
  });

  it("takes back a choice that couldn't be written", async () => {
    const { rows, errors } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Tags: change" }));
    rows.failNextWrite();
    fireEvent.click(screen.getByRole("option", { name: "Red" }));
    expect(screen.getByRole("option", { name: "Red" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(errors).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("option", { name: "Red" }).getAttribute("aria-selected")).toBe("false"));
  });
});

describe("negative", () => {
  it("shows a viewer the values, with nothing to change", async () => {
    setup({ cells: () => ({ [PROPS.text.id]: "Read me" }) }, false);
    await screen.findByText("Read me");
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("shows nothing for a row it doesn't hold, or a database with no live properties", async () => {
    setup({}, true, "r_none");
    await waitFor(() => expect(screen.queryByText("Loading")).toBeNull());
    expect(document.querySelector("dl")).toBeNull();
    cleanup();
    setup({ properties: [{ ...PROPS.text, deletedAt: "2026-12-01T00:00:00.000Z" }] });
    await waitFor(() => expect(screen.queryByText("Loading")).toBeNull());
    expect(document.querySelector("dl")).toBeNull();
  });

  it("keeps the editor open on a bad value, and reports a failed write", async () => {
    const { rows, errors } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Cost: change" }));
    fireEvent.change(screen.getByLabelText("Edit Cost"), { target: { value: "lots" } });
    fireEvent.keyDown(screen.getByLabelText("Edit Cost"), { key: "Enter" });
    expect(screen.getByRole("alert").textContent).toBe("Enter a number.");
    fireEvent.keyDown(screen.getByLabelText("Edit Cost"), { key: "Escape" });
    expect(screen.queryByLabelText("Edit Cost")).toBeNull();
    rows.failNextWrite();
    fireEvent.click(screen.getByRole("button", { name: "Shipped: change" }));
    await waitFor(() => expect(errors).toHaveLength(1));
  });
});

describe("edge cases", () => {
  it("says a value is empty, shows a set-aside one greyed, and a formula's result as not editable", async () => {
    const formula = { id: "p_formula000000000000000", name: "Total", version: 0, deletedAt: null, type: "formula" } as Property;
    const rows = sqliteRows();
    seedDatabase(rows, { count: 1, properties: [PROPS.text, PROPS.number, formula] });
    rows.db.prepare("UPDATE row_values SET unconverted = ? WHERE id = 'r_00001'").run(JSON.stringify({ [PROPS.number.id]: { property: PROPS.text, value: "ten-ish" } }));
    render(<Properties rows={rows} rowId="r_00001" />);
    const notes = await screen.findByRole("button", { name: "Notes: change" });
    expect(within(notes).getByText("Empty")).toBeTruthy();
    const cost = screen.getByRole("button", { name: "Cost: change" });
    expect(cost.querySelector(".kept")!.textContent).toBe("ten-ish");
    expect(within(cost).queryByText("Empty")).toBeNull();
    expect(screen.queryByRole("button", { name: "Total: change" })).toBeNull();
    // A formula whose definition hasn't arrived is still calculating, as the evaluator says: shown, not editable.
    expect(screen.getByText("Total").nextElementSibling!.textContent).toBe("Calculating…");
  });
});
