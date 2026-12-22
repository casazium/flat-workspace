// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Property, View } from "@workspace/schema";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeRows } from "../rows/testing.ts";
import { PICKER_ROWS } from "./RelationPicker.tsx";
import { memoryStorage, PROPS, Properties, seedDatabase, sqliteRows, Table, view, Views } from "./testing.tsx";

/**
 * Relations and rollups in a database's table and on a row's page (M3 PR 5): Tasks (d_1, with a Cost) relate to
 * Projects (d_2). Links are chosen in a picker, new relations and rollups made in the "New property" panel, and views
 * filter and sort on both. Writes go through the app's real SQL on node:sqlite; what reaches the queue is checked.
 */
afterEach(cleanup);

const pid = (name: string) => `p_${name.padEnd(22, "0")}`;
const base = { version: 0, deletedAt: null };
const project: Property = { ...base, id: pid("project"), name: "Project", type: "relation", targetDatabaseId: "d_2" };
const total: Property = { ...base, id: pid("total"), name: "Total", type: "rollup", relationPropertyId: project.id, targetPropertyId: pid("budget"), aggregate: "sum" };
const budget: Property = { ...base, id: pid("budget"), name: "Budget", type: "number", format: "plain" };

/** Projects d_2, with `names` as rows p_1…, each with a budget of 10 × its number; then edges `links` from Tasks rows. */
function projects(rows: FakeRows, names: string[], links: Array<[string, string]> = []) {
  rows.batch(() => {
    rows.put("page", { id: "d_2", workspace_id: "w_1", parent_id: null, scope: "workspace", kind: "database", title: "Projects", icon: null, sort_key: "a0001", trashed_at: null, created_by: "u_ada" });
    rows.put("database_property", { id: budget.id, database_id: "d_2", workspace_id: "w_1", position: "a0", property: JSON.stringify(budget) });
    names.forEach((name, i) => {
      const id = `p_${i + 1}`;
      rows.put("page", { id, workspace_id: "w_1", parent_id: "d_2", scope: "workspace", kind: "row", title: name, icon: null, sort_key: `a${String(i).padStart(4, "0")}`, trashed_at: null, created_by: "u_ada" });
      rows.put("row_values", { id, database_id: "d_2", workspace_id: "w_1", cells: JSON.stringify({ [budget.id]: 10 * (i + 1) }), unconverted: "{}" });
    });
    links.forEach(([from, to], i) => rows.put("relation_edge", { id: `e_${i}`, database_id: "d_1", workspace_id: "w_1", property_id: project.id, from_row: from, to_row: to }));
  });
}

function setup({ properties = [PROPS.number, project, total], names = ["Apollo", "Gemini"], links = [["r_00001", "p_1"], ["r_00001", "p_2"], ["r_00002", "p_2"]] as Array<[string, string]>, editable = true, views = [view("v_all", { name: "All" })] }: { properties?: Property[]; names?: string[]; links?: Array<[string, string]>; editable?: boolean; views?: Array<Omit<View, "databaseId">> } = {}) {
  const rows = sqliteRows();
  seedDatabase(rows, { count: 3, properties, views, cells: (i) => ({ [PROPS.number.id]: (i + 1) * 5 }) });
  projects(rows, names, links);
  rows.deliver();
  const errors: unknown[] = [];
  render(<Views rows={rows} editable={editable} errors={errors} storage={memoryStorage()} />);
  return { rows, errors };
}
const cell = (property: string, row: string) => screen.getByRole("gridcell", { name: `${property}, ${row}` });
const shown = () => screen.queryAllByRole("rowheader").map((c) => c.querySelector(".row-title")?.textContent);
const queuedTables = (rows: FakeRows) => rows.queue.map((q) => [q.op, q.table]);
const storedProperties = (rows: FakeRows, database: string) =>
  (rows.db.prepare("SELECT property FROM database_property WHERE database_id = ? ORDER BY position").all(database) as Array<{ property: string }>).map((r) => JSON.parse(r.property) as Property);

describe("positive", () => {
  it("shows a relation's linked rows and a rollup's sum, and links and unlinks rows in the picker", async () => {
    const { rows } = setup();
    await waitFor(() => expect(cell("Project", "Row 1").textContent).toBe("ApolloGemini"));
    expect(cell("Total", "Row 1").textContent).toBe("30");
    expect(cell("Total", "Row 2").textContent).toBe("20");
    expect(cell("Total", "Row 3").textContent).toBe("0");
    fireEvent.click(cell("Project", "Row 3"));
    const picker = await screen.findByRole("dialog", { name: "Project of Row 3" });
    expect(within(picker).getByText("No rows linked.")).toBeTruthy();
    fireEvent.click(within(picker).getByLabelText("Gemini"));
    await waitFor(() => expect(cell("Total", "Row 3").textContent).toBe("20"));
    expect(within(picker).getByText("1 linked.")).toBeTruthy();
    expect((within(picker).getByLabelText("Gemini") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(picker).getByLabelText("Gemini"));
    await waitFor(() => expect(cell("Total", "Row 3").textContent).toBe("0"));
    expect(queuedTables(rows)).toEqual([
      ["PUT", "relation_edge"],
      ["DELETE", "relation_edge"],
    ]);
    fireEvent.click(within(picker).getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("adds a two-way relation to another database, then a rollup over it, from the New property panel", async () => {
    const { rows } = setup({ properties: [PROPS.number], links: [] });
    await screen.findByRole("gridcell", { name: "Cost, Row 1" });
    fireEvent.click(screen.getByRole("button", { name: "Add a property" }));
    let panel = await screen.findByRole("dialog", { name: "New property" });
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "Projects" } });
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "relation" } });
    const target = (await within(panel).findByLabelText("Links to")) as HTMLSelectElement;
    // Another database first: a relation usually links two.
    expect(target.value).toBe("d_2");
    expect([...target.options].map((o) => o.text)).toEqual(["Projects", "Tasks (this database)"]);
    expect((within(panel).getByLabelText("Its name there") as HTMLInputElement).value).toBe("Tasks");
    fireEvent.click(within(panel).getByRole("button", { name: "Add property" }));
    await screen.findByRole("dialog", { name: "Property Projects" });
    const [relation] = storedProperties(rows, "d_1").slice(-1) as [Extract<Property, { type: "relation" }>];
    expect(relation).toMatchObject({ name: "Projects", type: "relation", targetDatabaseId: "d_2" });
    expect(storedProperties(rows, "d_2").at(-1)).toMatchObject({ id: relation.backlinkPropertyId, name: "Tasks", targetDatabaseId: "d_1", backlinkPropertyId: relation.id });
    // The new relation's settings open; its type can't change.
    expect((within(screen.getByRole("dialog", { name: "Property Projects" })).getByLabelText("Type") as HTMLSelectElement).disabled).toBe(true);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Property Projects" })).getByRole("button", { name: "Close" }));

    fireEvent.click(screen.getByRole("button", { name: "Add a property" }));
    panel = await screen.findByRole("dialog", { name: "New property" });
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "Budgets" } });
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "rollup" } });
    expect([...(within(panel).getByLabelText("Read") as HTMLSelectElement).options].map((o) => o.text)).toEqual(["Name", "Budget", "Tasks"]);
    fireEvent.change(within(panel).getByLabelText("Read"), { target: { value: budget.id } });
    fireEvent.change(within(panel).getByLabelText("Then"), { target: { value: "max" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add property" }));
    await screen.findByRole("dialog", { name: "Property Budgets" });
    expect(storedProperties(rows, "d_1").at(-1)).toMatchObject({ name: "Budgets", type: "rollup", relationPropertyId: relation.id, targetPropertyId: budget.id, aggregate: "max" });
  });

  it("shows and changes links on a row's page, with its rollup", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { count: 1, properties: [project, total] });
    projects(rows, ["Apollo", "Gemini"], [["r_00001", "p_1"]]);
    render(<Properties rows={rows} rowId="r_00001" />);
    const link = await screen.findByRole("button", { name: "Project: change" });
    expect(link.textContent).toBe("Apollo");
    expect(screen.getByText("Total").nextElementSibling!.textContent).toBe("10");
    fireEvent.click(link);
    const picker = await screen.findByRole("dialog", { name: "Project of Row 1" });
    fireEvent.click(within(picker).getByLabelText("Apollo"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Project: change" }).textContent).toBe("Empty"));
    expect(screen.getByText("Total").nextElementSibling!.textContent).toBe("0");
    fireEvent.keyDown(picker, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("filters on a relation's linked row and on a rollup's value, and sorts by a rollup", async () => {
    setup({
      views: [
        view("v_has", { name: "Has Apollo", filters: [{ propertyId: project.id, operator: "contains", value: "p_1" }] }),
        view("v_none", { name: "No project", filters: [{ propertyId: project.id, operator: "isEmpty" }] }),
        view("v_big", { name: "Big", filters: [{ propertyId: total.id, operator: "greaterThan", value: 15 }] }),
        view("v_sorted", { name: "Sorted", sorts: [{ propertyId: total.id, direction: "desc" }] }),
      ],
    });
    await waitFor(() => expect(shown()).toEqual(["Row 1"]));
    fireEvent.click(screen.getByRole("tab", { name: /No project/ }));
    await waitFor(() => expect(shown()).toEqual(["Row 3"]));
    fireEvent.click(screen.getByRole("tab", { name: /Big/ }));
    await waitFor(() => expect(shown()).toEqual(["Row 1", "Row 2"]));
    fireEvent.click(screen.getByRole("tab", { name: /Sorted/ }));
    await waitFor(() => expect(shown()).toEqual(["Row 1", "Row 2", "Row 3"]));
  });
});

describe("negative", () => {
  it("shows a viewer links and results, but no picker", async () => {
    setup({ editable: false });
    await waitFor(() => expect(cell("Project", "Row 1").textContent).toBe("ApolloGemini"));
    fireEvent.click(cell("Project", "Row 1"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add a property" })).toBeNull();
  });

  it("reports a link the device couldn't write, and leaves the cell as it was", async () => {
    const { rows, errors } = setup();
    await waitFor(() => expect(cell("Project", "Row 3").textContent).toBe(""));
    fireEvent.click(cell("Project", "Row 3"));
    const picker = await screen.findByRole("dialog", { name: "Project of Row 3" });
    rows.failNextWrite();
    fireEvent.click(within(picker).getByLabelText("Apollo"));
    await waitFor(() => expect(errors).toHaveLength(1));
    expect(rows.queue).toEqual([]);
    expect(cell("Project", "Row 3").textContent).toBe("");
  });

  it("refuses a taken name, on this database or for the other side, and a rollup with no relation to read through", async () => {
    const { rows } = setup({ properties: [PROPS.number], links: [] });
    await screen.findByRole("gridcell", { name: "Cost, Row 1" });
    fireEvent.click(screen.getByRole("button", { name: "Add a property" }));
    const panel = await screen.findByRole("dialog", { name: "New property" });
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "Cost" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add property" }));
    expect(within(panel).getByRole("alert").textContent).toBe("Another property has this name.");
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "Projects" } });
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "relation" } });
    fireEvent.change(await within(panel).findByLabelText("Its name there"), { target: { value: "Budget" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add property" }));
    expect(within(panel).getByRole("alert").textContent).toBe("The other side's name: another property has this name.");
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "rollup" } });
    expect(within(panel).getByText("A rollup reads related rows: add a relation first.")).toBeTruthy();
    expect((within(panel).getByRole("button", { name: "Add property" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(rows.queue).toEqual([]);
  });
});

describe("edge cases", () => {
  it("reports a database list the device couldn't read, and closes the panel with Escape", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { count: 1, properties: [PROPS.number] });
    const errors: unknown[] = [];
    render(<Table rows={rows} errors={errors} loadDatabases={() => Promise.reject(new Error("closed"))} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a property" }));
    const panel = await screen.findByRole("dialog", { name: "New property" });
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "relation" } });
    await waitFor(() => expect(errors).toEqual([new Error("closed")]));
    fireEvent.click(screen.getByRole("button", { name: "Add a property" }));
    fireEvent.keyDown(await screen.findByRole("dialog", { name: "New property" }), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("relates a database to itself, the mirror's name checked against this database's names", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { count: 2, properties: [PROPS.number] });
    render(<Table rows={rows} />);
    fireEvent.click(await screen.findByRole("button", { name: "Add a property" }));
    const panel = await screen.findByRole("dialog", { name: "New property" });
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "Blocks" } });
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "relation" } });
    // Only this database: it is the one offered.
    expect(((await within(panel).findByLabelText("Links to")) as HTMLSelectElement).value).toBe("d_1");
    fireEvent.change(within(panel).getByLabelText("Its name there"), { target: { value: "Blocks" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add property" }));
    expect(within(panel).getByRole("alert").textContent).toBe("The other side's name: another property has this name.");
    fireEvent.click(within(panel).getByLabelText("Show the links on the other database too"));
    expect(within(panel).queryByLabelText("Its name there")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Add property" }));
    await screen.findByRole("dialog", { name: "Property Blocks" });
    expect(storedProperties(rows, "d_1").at(-1)).toEqual(expect.objectContaining({ name: "Blocks", targetDatabaseId: "d_1" }));
    expect(storedProperties(rows, "d_1").at(-1)).not.toHaveProperty("backlinkPropertyId");
  });

  it("searches the picker ignoring case and accents, lists linked rows first, and says when nothing matches", async () => {
    setup({ names: ["Zeta", "Éclair", "eclipse", "Apollo"], links: [["r_00001", "p_4"]] });
    await waitFor(() => expect(cell("Project", "Row 1").textContent).toBe("Apollo"));
    fireEvent.click(cell("Project", "Row 1"));
    const picker = await screen.findByRole("dialog", { name: "Project of Row 1" });
    const listed = () => within(picker).queryAllByRole("checkbox").map((c) => c.parentElement!.textContent);
    expect(listed()).toEqual(["Apollo", "Zeta", "Éclair", "eclipse"]);
    fireEvent.change(within(picker).getByLabelText("Find a row"), { target: { value: "  ECL " } });
    expect(listed()).toEqual(["Éclair", "eclipse"]);
    fireEvent.change(within(picker).getByLabelText("Find a row"), { target: { value: "nothing" } });
    expect(listed()).toEqual([]);
    expect(within(picker).getByText("No rows match.")).toBeTruthy();
  });

  it("opens the picker with what was typed, and lists at most a page of rows, saying how many more", async () => {
    const names = Array.from({ length: PICKER_ROWS + 3 }, (_, i) => `Project ${i + 1}`);
    setup({ names, links: [] });
    await screen.findByRole("gridcell", { name: "Project, Row 1" });
    fireEvent.click(cell("Project", "Row 2"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    fireEvent.keyDown(screen.getByRole("grid"), { key: "P" });
    const picker = await screen.findByRole("dialog", { name: "Project of Row 2" });
    expect((within(picker).getByLabelText("Find a row") as HTMLInputElement).value).toBe("P");
    expect(within(picker).getAllByRole("checkbox")).toHaveLength(PICKER_ROWS);
    expect(within(picker).getByText("3 more: search to find them.")).toBeTruthy();
    fireEvent.change(within(picker).getByLabelText("Find a row"), { target: { value: "Project 53" } });
    expect(within(picker).getAllByRole("checkbox")).toHaveLength(1);
  });

  it("says when the other database has no rows, and shows a relation to it as empty", async () => {
    setup({ names: [], links: [] });
    await screen.findByRole("gridcell", { name: "Project, Row 1" });
    expect(cell("Total", "Row 1").textContent).toBe("0");
    fireEvent.click(cell("Project", "Row 1"));
    const picker = await screen.findByRole("dialog", { name: "Project of Row 1" });
    expect(within(picker).getByText("The other database has no rows yet.")).toBeTruthy();
  });

  it("notes a filter on a result still calculating, rather than filter part of the column", async () => {
    const formula: Property = { ...base, id: pid("formula"), name: "Score", type: "formula" };
    setup({ properties: [PROPS.number, formula], links: [], views: [view("v_f", { name: "F", filters: [{ propertyId: formula.id, operator: "equals", value: 1 }] })] });
    await waitFor(() => expect(shown()).toEqual(["Row 1", "Row 2", "Row 3"]));
    expect(cell("Score", "Row 1").textContent).toBe("Calculating…");
    fireEvent.click(screen.getByRole("button", { name: /^Filter/ }));
    expect(await screen.findByText("Filter 1 isn't applied until every row's result is ready.")).toBeTruthy();
  });
});
