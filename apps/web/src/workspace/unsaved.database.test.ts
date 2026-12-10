import { describe, expect, it } from "vitest";
import { PROPS, seedDatabase, view } from "../database/testing.tsx";
import { sqliteRows } from "../rows/testing.ts";
import type { Unsaved } from "../rows/writes.ts";
import { describeUnsaved, unsavedReason } from "./unsaved.ts";

/**
 * Refused database changes in "couldn't save" (M3 PR 3): named by the row or property they changed, as the device
 * holds it, and explained in the server's own words, which say which value or limit.
 */
const refused = (over: Partial<Unsaved>): Unsaved => ({
  id: "o_1",
  table: "row_values",
  rowId: "r_00001",
  op: "PATCH",
  data: {},
  status: "rejected:invalid",
  reason: "Status: one of its options expected",
  at: "2026-12-10T10:00:00.000Z",
  ...over,
});
const none = () => undefined;
const prop = (over: Record<string, unknown> = {}) => JSON.stringify({ ...PROPS.text, ...over });

describe("positive", () => {
  it("describes formula changes by the formula's name", () => {
    expect(describeUnsaved(refused({ table: "formula_definition", op: "PUT", name: "Total" }), none)).toBe("Adding the formula “Total”");
    expect(describeUnsaved(refused({ table: "formula_definition", name: "Total" }), none)).toBe("Changing the formula “Total”");
    expect(describeUnsaved(refused({ table: "property_conflicts", op: "DELETE" }), none)).toBe("Dismissing a formula edit that didn't save");
  });

  it("describes each kind of database change", () => {
    const named = { name: "Row 1" };
    expect(describeUnsaved(refused(named), none)).toBe("Editing “Row 1”");
    expect(describeUnsaved(refused({ ...named, op: "PUT" }), none)).toBe("Values of the new row “Row 1”");
    expect(describeUnsaved(refused({ table: "database_property", op: "PUT", data: { property: prop() } }), none)).toBe("Adding the property “Notes”");
    expect(describeUnsaved(refused({ table: "database_property", data: { property: prop({ name: "Memo" }) } }), none)).toBe("Changing the property “Memo”");
    expect(describeUnsaved(refused({ table: "database_property", data: { property: prop({ deletedAt: "2026-12-10T00:00:00Z" }) } }), none)).toBe("Deleting the property “Notes”");
    expect(describeUnsaved(refused({ table: "database_property", data: { position: "a2" }, name: "Notes" }), none)).toBe("Moving the property “Notes”");
    expect(describeUnsaved(refused({ table: "relation_edge", op: "PUT", ...named }), none)).toBe("Linking “Row 1”");
    const viewData = (name: unknown) => ({ view: JSON.stringify({ id: "v_1", name }) });
    expect(describeUnsaved(refused({ table: "database_view", op: "PUT", data: viewData("Board") }), none)).toBe("Adding the view “Board”");
    expect(describeUnsaved(refused({ table: "database_view", data: viewData("Open work") }), none)).toBe("Changing the view “Open work”");
    expect(describeUnsaved(refused({ table: "database_view", op: "DELETE", name: "Old" }), none)).toBe("Deleting the view “Old”");
    expect(describeUnsaved({ ...refused({}), table: "page", op: "PUT", data: { kind: "database", title: "Tasks" } }, none)).toBe("New database “Tasks”");
    expect(describeUnsaved({ ...refused({}), table: "page", op: "PUT", data: { kind: "row", title: "" } }, none)).toBe("New row");
  });

  it("explains a refusal in the server's words, as a sentence", () => {
    expect(unsavedReason(refused({}))).toBe("Status: one of its options expected.");
    expect(unsavedReason(refused({ status: "rejected:too_large", reason: "a database has at most 200 properties" }))).toBe("A database has at most 200 properties.");
    expect(unsavedReason(refused({ status: "rejected:forbidden", reason: "guests can't change databases yet" }))).toBe("Guests can't change databases yet.");
  });

  it("names a refused change by the row or property it changed, as the device holds it now", async () => {
    const rows = sqliteRows();
    seedDatabase(rows, { count: 1, views: [view("v_all", { name: "All" })] });
    await rows.refuse([
      refused({ id: "o_cell" }),
      refused({ id: "o_prop", table: "database_property", rowId: PROPS.number.id, data: { position: "a9" } }),
      refused({ id: "o_page", table: "page", rowId: "r_00001", data: { title: "x" } }),
      refused({ id: "o_gone", rowId: "r_none" }),
      refused({ id: "o_view", table: "database_view", rowId: "v_all", op: "DELETE" }),
      refused({ id: "o_form", table: "formula_definition", rowId: PROPS.number.id, data: { source: "1" }, status: "conflict" }),
    ]);
    const list = await rows.unsaved();
    expect(list.map((u) => [u.id, u.name])).toEqual([
      ["o_cell", "Row 1"],
      ["o_form", "Cost"],
      ["o_gone", undefined],
      ["o_page", undefined],
      ["o_prop", "Cost"],
      ["o_view", "All"],
    ]);
    expect(list.map((u) => describeUnsaved(u, none))).toEqual(["Editing “Row 1”", "Changing the formula “Cost” (someone else changed it first; yours is kept with the formula)", "Editing a row", "Renaming a page to “x”", "Moving the property “Cost”", "Deleting the view “All”"]);
  });
});

describe("negative", () => {
  it("says a formula edit that lost is kept with the formula, whether it lost or followed one that did", () => {
    for (const status of ["conflict", "skipped:dependency"] as const) {
      expect(describeUnsaved(refused({ table: "formula_definition", name: "Total", status }), none)).toBe("Changing the formula “Total” (someone else changed it first; yours is kept with the formula)");
    }
    expect(describeUnsaved(refused({ table: "formula_definition", status: "conflict" }), none)).toBe("Changing a formula (someone else changed it first; yours is kept with the formula)");
  });

  it("falls back to general words for a refusal without the server's reason, or for a row gone", () => {
    expect(unsavedReason(refused({ reason: null }))).toBe("The server couldn't accept the change.");
    expect(unsavedReason(refused({ reason: "   " }))).toBe("The server couldn't accept the change.");
    expect(unsavedReason(refused({ status: "rejected:not_found", reason: "row r_1 not found" }))).toBe("The database or row isn't here any more.");
    expect(unsavedReason(refused({ status: "skipped:dependency", reason: null }))).toBe("An earlier change to the same row or property wasn't saved.");
    expect(unsavedReason(refused({ status: "rejected:request", reason: "the server refused the request (400)" }))).toBe("The server refused the request (400).");
    expect(unsavedReason(refused({ status: "expired", reason: null }))).toBe("It was made more than 30 days ago.");
  });

  it("describes a view change it can't read, or whose view is gone, as a change to a view", () => {
    expect(describeUnsaved(refused({ table: "database_view", data: { view: "{broken" } }), none)).toBe("Changing a view");
    expect(describeUnsaved(refused({ table: "database_view", op: "PUT", data: { view: "5" } }), none)).toBe("Adding a view");
    expect(describeUnsaved(refused({ table: "database_view", op: "DELETE", data: {} }), none)).toBe("Deleting a view");
  });

  it("describes a property change it can't read as a change to a property", () => {
    expect(describeUnsaved(refused({ table: "database_property", data: { property: "{broken" } }), none)).toBe("Moving a property");
    expect(describeUnsaved(refused({ table: "database_property", op: "PUT", data: { property: "5" } }), none)).toBe("Adding a property");
    expect(describeUnsaved(refused({ table: "database_property", data: {} }), none)).toBe("Moving a property");
  });
});

describe("edge cases", () => {
  it("prefers the name a change carried to the device's, takes a property sent as an object, and quotes a blank title as Untitled", () => {
    expect(describeUnsaved(refused({ table: "database_property", op: "PUT", data: { property: prop({ name: "Sent" }) }, name: "Held" }), none)).toBe("Adding the property “Sent”");
    expect(describeUnsaved(refused({ table: "database_property", data: { property: { ...PROPS.date } } }), none)).toBe("Changing the property “Due”");
    expect(describeUnsaved(refused({ table: "database_property", data: { property: prop({ name: 5 }) }, name: "Held" }), none)).toBe("Changing the property “Held”");
    expect(describeUnsaved(refused({ name: "  " }), none)).toBe("Editing “Untitled”");
    expect(describeUnsaved(refused({ table: "property_conflicts", op: "DELETE" }), none)).toBe("Dismissing a formula edit that didn't save");
    expect(describeUnsaved(refused({ table: "database_view", data: { view: { name: "Sent" } }, name: "Held" }), none)).toBe("Changing the view “Sent”");
    expect(describeUnsaved(refused({ table: "database_view", data: { view: JSON.stringify({ name: 7 }) }, name: "Held" }), none)).toBe("Changing the view “Held”");
  });
});
