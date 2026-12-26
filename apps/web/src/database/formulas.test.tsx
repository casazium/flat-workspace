// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Property } from "@workspace/schema";
import { titlePropertyId } from "@workspace/schema/title";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeRows } from "../rows/testing.ts";
import { PREVIEW_ROWS } from "./FormulaEditor.tsx";
import { memoryStorage, PROPS, seedDatabase, sqliteRows, view, Views } from "./testing.tsx";

/**
 * Formulas in a database (M3 PR 5b): made from the New property panel, edited with live problems, fixes and a preview,
 * saved by id against the revision shown, and lost edits shown to their author to use or dismiss. Writes go through the
 * app's real SQL on node:sqlite, and what reaches the queue is checked.
 */
afterEach(cleanup);

const score: Property = { id: "p_score000000000000000000", name: "Score", version: 0, deletedAt: null, type: "formula" };
const costRef = `[#${PROPS.number.id}]`;

type Setup = { source?: string | null; rev?: number; languageVersion?: number; editable?: boolean; conflicts?: Array<{ id: string; source: string }>; count?: number; extra?: Property[] };
function setup({ source = "", rev = 0, languageVersion = 1, editable = true, conflicts = [], count = 3, extra = [] }: Setup = {}) {
  const rows = sqliteRows();
  seedDatabase(rows, { count, properties: [PROPS.number, score, ...extra], views: [view("v_all", { name: "All" })], cells: (i) => ({ [PROPS.number.id]: (i + 1) * 10 }) });
  rows.batch(() => {
    if (source !== null) definition(rows, source, rev, languageVersion);
    conflicts.forEach((c, i) =>
      rows.put("property_conflicts", { id: c.id, workspace_id: "w_1", property_id: score.id, source: c.source, language_version: 1, base_rev: 0, created_at: `2026-12-10T0${i}:00:00.000Z` }),
    );
  });
  rows.deliver();
  const errors: unknown[] = [];
  render(<Views rows={rows} editable={editable} errors={errors} storage={memoryStorage()} />);
  return { rows, errors };
}
function definition(rows: FakeRows, source: string, rev: number, languageVersion = 1) {
  rows.put("formula_definition", { id: score.id, database_id: "d_1", workspace_id: "w_1", language_version: languageVersion, source, rev, disabled: 0, updated_by: "u_ada", updated_at: "2026-12-10T00:00:00.000Z" });
}
const cell = (row: string) => screen.getByRole("gridcell", { name: `Score, ${row}` });
async function openEditor() {
  fireEvent.click(await screen.findByRole("button", { name: "Score" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "Property Score" })).getByRole("button", { name: "Edit formula" }));
  return screen.findByRole("dialog", { name: "Formula Score" });
}
const source = (editor: HTMLElement) => within(editor).getByLabelText("Formula") as HTMLTextAreaElement;
const type = (editor: HTMLElement, text: string) => fireEvent.change(source(editor), { target: { value: text } });
const problems = (editor: HTMLElement) => within(editor).queryAllByRole("listitem").filter((li) => li.closest(".formula-problems") !== null).map((li) => li.textContent);
const stored = (rows: FakeRows) => (rows.db.prepare("SELECT source FROM formula_definition WHERE id = ?").get(score.id) as { source: string }).source;

describe("positive", () => {
  it("makes a formula from the New property panel, then edits it with a preview, and saves it by id", async () => {
    const { rows } = setup({ source: null, extra: [] });
    await screen.findByRole("gridcell", { name: "Cost, Row 1" });
    fireEvent.click(screen.getByRole("button", { name: "Add a property" }));
    const panel = await screen.findByRole("dialog", { name: "New property" });
    fireEvent.change(within(panel).getByLabelText("Name"), { target: { value: "Double" } });
    fireEvent.change(within(panel).getByLabelText("Type"), { target: { value: "formula" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add property" }));
    const editor = await screen.findByRole("dialog", { name: "Formula Double" });
    expect(source(editor).value).toBe("");
    // Commas are typed; names in brackets.
    type(editor, 'IF([Cost] > 15, [Cost] * 2, "small")');
    expect(problems(editor)).toEqual([]);
    const preview = within(editor).getByRole("region", { name: "Preview" });
    expect([...preview.querySelectorAll("dd")].map((d) => d.textContent)).toEqual(["small", "40", "60"]);
    fireEvent.click(within(editor).getByRole("button", { name: "Save formula" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const id = rows.queue.find((q) => q.table === "formula_definition" && q.op === "PUT")!.id;
    expect(rows.queue.map((q) => [q.op, q.table])).toEqual([
      ["PUT", "database_property"],
      ["PUT", "formula_definition"],
      ["PATCH", "formula_definition"],
    ]);
    expect(rows.queue.at(-1)).toMatchObject({ baseRev: 0, afterOpId: expect.any(String) });
    expect((rows.db.prepare("SELECT source FROM formula_definition WHERE id = ?").get(id) as { source: string }).source).toBe(
      `IF([#${PROPS.number.id}] > 15; [#${PROPS.number.id}] * 2; "small")`,
    );
    await waitFor(() => expect(screen.getByRole("gridcell", { name: "Double, Row 3" }).textContent).toBe("60"));
  });

  it("shows a stored formula by name, reads each row's name, and saves against the revision it opened with", async () => {
    const { rows } = setup({ source: `${costRef} + 1`, rev: 4 });
    await waitFor(() => expect(cell("Row 1").textContent).toBe("11"));
    const editor = await openEditor();
    expect(source(editor).value).toBe("[Cost] + 1");
    type(editor, '[Name] & ": " & [Cost]');
    const preview = [...within(editor).getByRole("region", { name: "Preview" }).querySelectorAll("dd")].map((d) => d.textContent);
    expect(preview).toEqual(["Row 1: 10", "Row 2: 20", "Row 3: 30"]);
    fireEvent.keyDown(source(editor), { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(stored(rows)).toBe(`[#${titlePropertyId("d_1")}] & ": " & ${costRef}`));
    expect(rows.queue).toEqual([{ op: "PATCH", id: score.id, table: "formula_definition", baseRev: 4 }]);
    await waitFor(() => expect(cell("Row 2").textContent).toBe("Row 2: 20"));
  });

  it("shows this person's lost edits, uses one and dismisses another, each dismissal reaching the server", async () => {
    const { rows } = setup({ source: "1", conflicts: [{ id: "i_1:o_a", source: `${costRef} * 3` }, { id: "i_1:o_b", source: "7" }] });
    const notice = await screen.findByRole("status");
    expect(notice.textContent).toBe("Your edit to a formula didn't save: Score");
    fireEvent.click(within(notice).getByRole("button", { name: "Score" }));
    const editor = await screen.findByRole("dialog", { name: "Formula Score" });
    const lost = within(editor).getByRole("region", { name: "Edits that didn't save" });
    expect([...lost.querySelectorAll("code")].map((c) => c.textContent)).toEqual(["[Cost] * 3", "7"]);
    fireEvent.click(within(lost).getAllByRole("button", { name: "Dismiss" })[1]!);
    await waitFor(() => expect(within(lost).getAllByRole("button", { name: "Use mine" })).toHaveLength(1));
    fireEvent.click(within(lost).getByRole("button", { name: "Use mine" }));
    expect(source(editor).value).toBe("[Cost] * 3");
    fireEvent.click(within(editor).getByRole("button", { name: "Save formula" }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    expect(stored(rows)).toBe(`${costRef} * 3`);
    expect(rows.queue.map((q) => [q.op, q.table, q.id])).toEqual([
      ["DELETE", "property_conflicts", "i_1:o_b"],
      ["PATCH", "formula_definition", score.id],
      ["DELETE", "property_conflicts", "i_1:o_a"],
    ]);
  });
});

describe("negative", () => {
  it("names what is wrong as it is typed, and won't save until it is right", async () => {
    const { rows } = setup({ source: "1" });
    const editor = await openEditor();
    const save = within(editor).getByRole("button", { name: "Save formula" }) as HTMLButtonElement;
    for (const [typed, said] of [
      ["[Nope] + 1", "Error[Nope]: No property is called [Nope]."],
      ["1 +", "Error: The formula ends too soon."],
      ["IF(1; 2; 3; 4)", "ErrorIF(1; 2; 3; 4): IF takes 1 to 3 arguments, not 4."],
      ["SUM()", "ErrorSUM(): SUM takes at least 1 argument, not 0."],
      ["NOPE(1)", "ErrorNOPE(1): There's no function called NOPE."],
      ["Cost * 2", "ErrorCost: “Cost” isn't a function or a value. Put a property's name in brackets: [Cost].Fix"],
    ] as const) {
      type(editor, typed);
      expect(problems(editor)[0]).toBe(said);
      expect(save.disabled).toBe(true);
      expect(source(editor).getAttribute("aria-invalid")).toBe("true");
      expect(within(editor).queryByRole("region", { name: "Preview" })).toBeNull();
    }
    fireEvent.click(save);
    expect(rows.queue).toEqual([]);
    // The last one's fix puts the name in brackets.
    fireEvent.click(within(editor).getByRole("button", { name: "Fix" }));
    expect(source(editor).value).toBe("[Cost] * 2");
    expect(save.disabled).toBe(false);
  });

  it("offers no editor to a viewer, and says when a formula hasn't arrived or needs a newer app", async () => {
    setup({ source: "1", editable: false });
    await waitFor(() => expect(cell("Row 1").textContent).toBe("1"));
    // A viewer's column opens its width alone (decision 0161).
    fireEvent.click(screen.getByRole("button", { name: "Score" }));
    expect(within(screen.getByRole("dialog", { name: "Column Score" })).getAllByRole("button").map((b) => b.textContent)).toEqual(["Narrower", "Wider", "Fit to values", "Reset", "Close"]);
    expect(screen.queryByRole("button", { name: /formula/i })).toBeNull();
    cleanup();
    setup({ source: null });
    expect((await openEditor()).textContent).toContain("This formula hasn't reached this device yet.");
    cleanup();
    setup({ source: "1", languageVersion: 9 });
    expect((await openEditor()).textContent).toContain("written for a newer version of formulas");
  });

  it("reports a save the device couldn't write and keeps the editor open with the draft", async () => {
    const { rows, errors } = setup({ source: "1" });
    const editor = await openEditor();
    type(editor, "2");
    rows.failNextWrite();
    fireEvent.click(within(editor).getByRole("button", { name: "Save formula" }));
    await waitFor(() => expect(errors).toHaveLength(1));
    expect(source(editor).value).toBe("2");
    expect(rows.queue).toEqual([]);
  });
});

describe("edge cases", () => {
  it("names each formula with a lost edit once, skips a deleted one, and lets only an editor open them", async () => {
    const other: Property = { id: "p_other000000000000000000", name: "Other", version: 0, deletedAt: null, type: "formula" };
    const gone: Property = { id: "p_gone0000000000000000000", name: "Gone", version: 0, deletedAt: "2026-12-10T00:00:00.000Z", type: "formula" };
    const lost = (rows: FakeRows) =>
      rows.batch(() => {
        for (const [id, property, src] of [["i:o_1", other.id, "1"], ["i:o_2", gone.id, "2"], ["i:o_3", other.id, "3"]] as const) {
          rows.put("property_conflicts", { id, workspace_id: "w_1", property_id: property, source: src, language_version: 1, base_rev: 0, created_at: "2026-12-10T05:00:00.000Z" });
        }
      });
    let { rows } = setup({ source: "1", conflicts: [{ id: "i:o_0", source: "" }], extra: [other, gone] });
    lost(rows);
    const notice = await screen.findByText(/^Your edits to some formulas didn't save:/);
    expect(notice.textContent).toBe("Your edits to some formulas didn't save: Score, Other");
    fireEvent.click(within(notice).getByRole("button", { name: "Score" }));
    // An empty lost edit still shows as something.
    expect([...(await screen.findByRole("region", { name: "Edits that didn't save" })).querySelectorAll("code")].map((c) => c.textContent)).toEqual(["(empty)"]);
    cleanup();
    ({ rows } = setup({ source: "1", editable: false, extra: [other, gone] }));
    lost(rows);
    const seen = await screen.findByText(/didn't save/);
    expect(seen.textContent).toBe("Your edit to a formula didn't save: Other");
    expect(within(seen).queryByRole("button")).toBeNull();
  });

  it("fixes a problem with one click, and warns of a comma between numbers without refusing it", async () => {
    setup({ source: "1" });
    const editor = await openEditor();
    type(editor, "IF(1; 2, 3)");
    expect(problems(editor)[0]).toMatch(/^Error,: Separate arguments the same way throughout\./);
    fireEvent.click(within(editor).getByRole("button", { name: "Fix" }));
    expect(source(editor).value).toBe("IF(1; 2; 3)");
    expect(problems(editor)).toEqual([]);
    type(editor, "SUM(1,5)");
    expect(problems(editor)).toEqual(["WarningSUM(1,5): A comma separates arguments here. If you meant a decimal number, write it with a dot, such as 1.5."]);
    expect((within(editor).getByRole("button", { name: "Save formula" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("tells the editor when someone else changes the formula, and loads theirs on request", async () => {
    const { rows } = setup({ source: "1", rev: 1 });
    const editor = await openEditor();
    type(editor, "2");
    rows.batch(() => definition(rows, `${costRef}`, 2));
    expect((await within(editor).findByRole("status")).textContent).toMatch(/^Someone else changed this formula while you were editing/);
    fireEvent.click(within(editor).getByRole("button", { name: "Load theirs" }));
    expect(source(editor).value).toBe("[Cost]");
    type(editor, "[Cost] + 2");
    fireEvent.click(within(editor).getByRole("button", { name: "Save formula" }));
    await waitFor(() => expect(rows.queue).toEqual([{ op: "PATCH", id: score.id, table: "formula_definition", baseRev: 2 }]));
  });

  it("previews at most a few rows, saves an empty formula, and closes on Escape or Cancel", async () => {
    const { rows } = setup({ source: "1", count: PREVIEW_ROWS + 2 });
    let editor = await openEditor();
    expect(within(editor).getByRole("region", { name: "Preview" }).querySelectorAll("dd")).toHaveLength(PREVIEW_ROWS);
    type(editor, "   ");
    expect(within(editor).queryAllByRole("listitem")).toHaveLength(0);
    fireEvent.click(within(editor).getByRole("button", { name: "Save formula" }));
    await waitFor(() => expect(stored(rows)).toBe(""));
    editor = await openEditor();
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Formula Score" })).toBeNull();
    editor = await openEditor();
    fireEvent.click(within(editor).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
