// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Property } from "@workspace/schema";
import { afterEach, describe, expect, it } from "vitest";
import { PEOPLE, PROPS } from "./testing.tsx";
import { MAX_VIEW_NAME, noteText, viewNameProblem, ViewFilters, ViewSettings, ViewSorts } from "./ViewControls.tsx";
import type { Filter, Sort } from "./views.ts";
import { TITLE_PROPERTY } from "./views.ts";

/**
 * A view's filter, sort and settings controls (M3 PR 4) on their own: what each type's value looks like, and what
 * each change hands back. DatabaseView.test.tsx covers them writing to the device.
 */
afterEach(cleanup);

const ALL: Property[] = [TITLE_PROPERTY, ...Object.values(PROPS)];
function filters(list: Filter[], editable = true) {
  const changes: Filter[][] = [];
  render(<ViewFilters filters={list} properties={ALL} people={PEOPLE} notes={[]} editable={editable} onChange={(f) => changes.push(f)} />);
  return changes;
}
const value = () => screen.getByLabelText("Filter 1 value") as HTMLInputElement | HTMLSelectElement;
const optionTexts = (el: HTMLElement) => [...(el as HTMLSelectElement).options].map((o) => o.textContent);

describe("positive", () => {
  it("offers each type's own value: options, people, checked or not, a date", () => {
    for (const [property, choices] of [
      [PROPS.select, ["Choose…", "To do", "Done"]],
      [PROPS.multi, ["Choose…", "Red"]],
      [PROPS.person, ["Choose…", "Ada", "Lin"]],
      [PROPS.checkbox, ["Choose…", "checked", "not checked"]],
    ] as const) {
      const changes = filters([{ propertyId: property.id, operator: "equals" }]);
      expect(optionTexts(value())).toEqual(choices);
      fireEvent.change(value(), { target: { value: (value() as HTMLSelectElement).options[1]!.value } });
      expect(changes[0]![0]!.value).toBe(property.type === "checkbox" ? true : (value() as HTMLSelectElement).options[1]!.value);
      cleanup();
    }
    const changes = filters([{ propertyId: PROPS.date.id, operator: "before" }]);
    expect(value().getAttribute("type")).toBe("date");
    fireEvent.change(value(), { target: { value: "2026-12-31" } });
    fireEvent.blur(value());
    expect(changes).toEqual([[{ propertyId: PROPS.date.id, operator: "before", value: "2026-12-31" }]]);
  });

  it("keeps the value when the condition changes, and drops it for is empty", () => {
    const changes = filters([{ propertyId: PROPS.number.id, operator: "equals", value: 3 }]);
    fireEvent.change(screen.getByLabelText("Filter 1 condition"), { target: { value: "lessThan" } });
    fireEvent.change(screen.getByLabelText("Filter 1 condition"), { target: { value: "isEmpty" } });
    expect(changes).toEqual([[{ propertyId: PROPS.number.id, operator: "lessThan", value: 3 }], [{ propertyId: PROPS.number.id, operator: "isEmpty" }]]);
    cleanup();
    filters([{ propertyId: PROPS.number.id, operator: "isNotEmpty" }]);
    expect(screen.queryByLabelText("Filter 1 value")).toBeNull();
  });

  it("labels each sort's directions by its type, and adds a sort on a property not sorted on yet", () => {
    const changes: Sort[][] = [];
    render(
      <ViewSorts
        sorts={[
          { propertyId: "title", direction: "asc" },
          { propertyId: PROPS.date.id, direction: "desc" },
          { propertyId: PROPS.checkbox.id, direction: "asc" },
        ]}
        properties={ALL}
        editable
        onChange={(s) => changes.push(s)}
      />,
    );
    expect(optionTexts(screen.getByLabelText("Sort 1 direction"))).toEqual(["A to Z", "Z to A"]);
    expect(optionTexts(screen.getByLabelText("Sort 2 direction"))).toEqual(["Oldest first", "Newest first"]);
    expect(optionTexts(screen.getByLabelText("Sort 3 direction"))).toEqual(["Unchecked first", "Checked first"]);
    fireEvent.click(screen.getByRole("button", { name: "+ Add a sort" }));
    // A new sort takes the first property not sorted on yet.
    expect(changes[0]!.at(-1)).toEqual({ propertyId: PROPS.text.id, direction: "asc" });
  });

  it("changes a board's grouping and the properties it shows", () => {
    const changes: unknown[] = [];
    render(<ViewSettings view={{ id: "v_1", databaseId: "d_1", name: "B", type: "board", groupByPropertyId: PROPS.select.id, filters: [], sorts: [], hiddenPropertyIds: [PROPS.url.id] }} properties={ALL} canDelete onChange={(v) => changes.push({ hiddenPropertyIds: v.hiddenPropertyIds })} onDelete={() => changes.push("deleted")} />);
    // Only selects can group a board.
    expect(optionTexts(screen.getByLabelText("Group by"))).toEqual(["Status"]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Link" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Cost" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete this view" }));
    expect(changes).toEqual([{ hiddenPropertyIds: [] }, { hiddenPropertyIds: [PROPS.url.id, PROPS.number.id] }, "deleted"]);
  });
});

describe("negative", () => {
  it("names what's wrong with a view's name", () => {
    expect(viewNameProblem("")).toBe("A view needs a name.");
    expect(viewNameProblem(" \t\n")).toBe("A view needs a name.");
    expect(viewNameProblem("x".repeat(MAX_VIEW_NAME + 1))).toBe("A view's name can be at most 100 characters.");
  });

  it("refuses text that isn't a number, without changing the filter", () => {
    const changes = filters([{ propertyId: PROPS.number.id, operator: "equals", value: 3 }]);
    for (const typed of ["abc", "1.2.3", "--1", "Infinity", "1e999"]) {
      fireEvent.change(value(), { target: { value: typed } });
      fireEvent.keyDown(value(), { key: "Enter" });
      expect(screen.getByRole("alert").textContent).toBe("Enter a number.");
      expect(value().getAttribute("aria-invalid")).toBe("true");
    }
    expect(changes).toEqual([]);
  });

  it("lets a viewer read the filters but change nothing", () => {
    const changes = filters([{ propertyId: PROPS.select.id, operator: "equals", value: "o_done" }], false);
    expect((screen.getByLabelText("Filter 1 property") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText("Filter 1 condition") as HTMLSelectElement).disabled).toBe(true);
    expect(value().disabled).toBe(true);
    expect(changes).toEqual([]);
  });
});

describe("edge cases", () => {
  it("reads a formula or rollup's value as a number when it is one, text otherwise; a relation's as one of its rows", () => {
    const formula: Property = { id: "p_formula000000000000000", name: "Score", version: 0, deletedAt: null, type: "formula" };
    const relation: Property = { id: "p_relation00000000000000", name: "Project", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "d_2" };
    const changes: Filter[][] = [];
    const related = [{ id: "d_2", title: "Projects", properties: [], edges: {}, definitions: [], rows: [{ id: "p_1", title: "", icon: null, sortKey: "a", cells: {}, unconverted: {} }, { id: "p_2", title: "Gemini", icon: null, sortKey: "b", cells: {}, unconverted: {} }] }];
    const { rerender } = render(
      <ViewFilters filters={[{ propertyId: formula.id, operator: "equals" }]} properties={[formula, relation]} people={PEOPLE} related={related} notes={[]} editable onChange={(f) => changes.push(f)} />,
    );
    expect(optionTexts(screen.getByLabelText("Filter 1 condition"))).toEqual(["contains", "is", "is not", ">", "<", "is before", "is after", "is empty", "is not empty"]);
    for (const [typed, read] of [
      [" 1,250.5 ", 1250.5],
      ["-3e2", -300],
      ["2026-12-10", "2026-12-10"],
      ["ten", "ten"],
    ] as const) {
      fireEvent.change(value(), { target: { value: typed } });
      fireEvent.blur(value());
      expect(changes.at(-1)![0]!.value).toBe(read);
    }
    // The same value again changes nothing.
    rerender(<ViewFilters filters={[{ propertyId: formula.id, operator: "equals", value: 7 }]} properties={[formula, relation]} people={PEOPLE} related={related} notes={[]} editable onChange={(f) => changes.push(f)} />);
    const before = changes.length;
    fireEvent.change(value(), { target: { value: "7" } });
    fireEvent.blur(value());
    expect(changes).toHaveLength(before);
    rerender(<ViewFilters filters={[{ propertyId: relation.id, operator: "contains" }]} properties={[formula, relation]} people={PEOPLE} related={related} notes={[]} editable onChange={(f) => changes.push(f)} />);
    expect(optionTexts(value())).toEqual(["Choose…", "Untitled", "Gemini"]);
    fireEvent.change(value(), { target: { value: "p_2" } });
    expect(changes.at(-1)![0]).toEqual({ propertyId: relation.id, operator: "contains", value: "p_2" });
    // A relation to a database this device doesn't hold offers no rows.
    rerender(<ViewFilters filters={[{ propertyId: relation.id, operator: "contains" }]} properties={[formula, relation]} people={PEOPLE} notes={[]} editable onChange={(f) => changes.push(f)} />);
    expect(optionTexts(value())).toEqual(["Choose…"]);
  });

  it("accepts names at the limit, Unicode, and numbers with separators, signs and exponents", () => {
    expect(viewNameProblem("x".repeat(MAX_VIEW_NAME))).toBeNull();
    expect(viewNameProblem("進行中 🚀")).toBeNull();
    const changes = filters([{ propertyId: PROPS.number.id, operator: "equals" }]);
    for (const typed of ["1,234.5", " -0.5 ", "+3", ".5", "2e3"]) {
      fireEvent.change(value(), { target: { value: typed } });
      fireEvent.blur(value());
    }
    expect(changes.map((c) => c[0]!.value)).toEqual([1234.5, -0.5, 3, 0.5, 2000]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears a value left blank, and writes nothing when the text is unchanged", () => {
    const changes = filters([{ propertyId: "title", operator: "contains", value: "ship" }]);
    fireEvent.blur(value());
    fireEvent.change(value(), { target: { value: "   " } });
    fireEvent.blur(value());
    expect(changes).toEqual([[{ propertyId: "title", operator: "contains", value: undefined }]]);
    cleanup();
    const select = filters([{ propertyId: PROPS.checkbox.id, operator: "equals", value: false }]);
    expect((value() as HTMLSelectElement).value).toBe("no");
    fireEvent.change(value(), { target: { value: "" } });
    expect(select[0]![0]!.value).toBeUndefined();
  });

  it("says why each kind of note leaves a filter out", () => {
    expect(noteText({ index: 0, reason: "gone" })).toBe("Filter 1 isn't applied: its property was deleted.");
    expect(noteText({ index: 1, reason: "incomplete" })).toBe("Filter 2 isn't applied until it has a value.");
    expect(noteText({ index: 2, reason: "operator" })).toMatch(/^Filter 3 /);
    expect(noteText({ index: 49, reason: "undecodable" })).toMatch(/^Filter 50 /);
  });
});
