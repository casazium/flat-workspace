// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OptionPicker, type Pick } from "./OptionPicker.tsx";

/** The list a cell's value is chosen from (decision 0130). */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CHOICES: Pick[] = [
  { id: "todo", name: "To do", tint: "grey" },
  { id: "doing", name: "Doing", tint: "blue" },
  { id: "done", name: "Done", tint: "green" },
];
function setup({ chosen = [] as string[], several = false, clearable = false, make = true, typed = undefined as string | undefined, choices = CHOICES } = {}) {
  const calls: unknown[][] = [];
  render(
    <OptionPicker
      label="Status of First"
      field="Edit Status"
      choices={choices}
      chosen={new Set(chosen)}
      several={several}
      clearable={clearable}
      typed={typed}
      anchor={() => null}
      onChoose={(id) => void calls.push(["choose", id])}
      {...(make ? { onMake: (name: string) => void calls.push(["make", name]) } : {})}
      onClose={(how) => void calls.push(["close", how])}
    />,
  );
  return calls;
}
const field = () => screen.getByRole("combobox", { name: "Edit Status" }) as HTMLInputElement;
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const key = (k: string, more = {}) => fireEvent.keyDown(document.activeElement!, { key: k, ...more });
const lines = () => screen.queryAllByRole("option").map((o) => o.textContent);
/** The line the keyboard is on, as a screen reader is told. */
const active = () => document.getElementById(document.activeElement!.getAttribute("aria-activedescendant") ?? "")?.textContent;

describe("positive", () => {
  it("starts on the value it has, and takes another with the arrows and Enter", () => {
    const calls = setup({ chosen: ["doing"] });
    expect(document.activeElement).toBe(field());
    expect(active()).toBe("Doing");
    expect(screen.getByRole("option", { selected: true }).textContent).toBe("Doing");
    key("ArrowDown");
    expect(active()).toBe("Done");
    key("Enter");
    expect(calls).toEqual([["choose", "done"], ["close", "done"]]);
  });

  it("finds by typing, and takes a click", () => {
    const calls = setup();
    type("do");
    expect(lines()).toEqual(["Doing", "Done", "To do", "Make “do”"]);
    fireEvent.click(screen.getByRole("option", { name: "To do" }));
    expect(calls).toEqual([["choose", "todo"], ["close", "done"]]);
  });

  it("makes an option of a new name, trimmed", () => {
    const calls = setup();
    type(" Blocked ");
    expect(active()).toBe("Make “Blocked”");
    key("Enter");
    expect(calls).toEqual([["make", "Blocked"], ["close", "done"]]);
  });

  it("stays open for several, clearing the search after each, until Enter on nothing or Done", () => {
    const calls = setup({ several: true, chosen: ["done"], typed: "doi" });
    key("Enter");
    expect(field().value).toBe("");
    key("Enter");
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(calls).toEqual([["choose", "doing"], ["close", "done"], ["close", "done"]]);
    expect(screen.getByRole("listbox").getAttribute("aria-multiselectable")).toBe("true");
  });
});

describe("negative", () => {
  it("offers to make nothing where none can be made, or that exists", () => {
    const calls = setup({ make: false });
    type("Nobody");
    expect(lines()).toEqual([]);
    expect(screen.getByText("Nothing matches.")).toBeTruthy();
    key("ArrowDown");
    key("Enter");
    expect(calls).toEqual([["close", "done"]]);
    cleanup();
    setup();
    type("Done");
    expect(lines()).toEqual(["Done"]);
  });

  it("doesn't take a choice that only has the text inside a word", () => {
    const calls = setup();
    type("one");
    expect(lines()).toEqual(["Done", "Make “one”"]);
    key("Enter");
    expect(calls[0]).toEqual(["make", "one"]);
  });

  it("chooses nothing on Escape, or on Enter that ends a word being composed", () => {
    const calls = setup({ typed: "Done" });
    key("Enter", { isComposing: true });
    key("Enter", { keyCode: 229 });
    expect(calls).toEqual([]);
    key("Escape");
    expect(calls).toEqual([["close", "escape"]]);
  });
});

describe("edge cases", () => {
  it("offers No value only when there is one, and not in a search", () => {
    const calls = setup({ clearable: true });
    expect(lines()).toEqual(["No value", "To do", "Doing", "Done"]);
    type("d");
    expect(lines()).not.toContain("No value");
    type("");
    fireEvent.click(screen.getByRole("option", { name: "No value" }));
    expect(calls).toEqual([["choose", null], ["close", "done"]]);
  });

  it("goes round at both ends, and forgets where the arrows were when the search changes", () => {
    setup();
    expect(active()).toBeUndefined();
    key("ArrowUp");
    expect(active()).toBe("Done");
    key("ArrowDown");
    expect(active()).toBe("To do");
    type("doi");
    expect(active()).toBe("Doing");
  });

  it("says when there is nothing to choose yet", () => {
    setup({ choices: [] });
    expect(screen.getByText("No options yet. Type a name to make one.")).toBeTruthy();
    cleanup();
    setup({ choices: [], make: false });
    expect(screen.getByText("Nobody to choose.")).toBeTruthy();
  });

  it("tells options apart by case, and shows two of one name", () => {
    setup({ choices: [{ id: "a", name: "Sam" }, { id: "b", name: "Sam" }] });
    type("sam");
    expect(lines()).toEqual(["Sam", "Sam", "Make “sam”"]);
    expect(active()).toBe("Sam");
  });

  it("gives a phone's keyboard to the list, not the field, unless something was typed", () => {
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("coarse"), addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
    // A tablet's too, though its window is wide.
    setup();
    expect(document.activeElement).toBe(screen.getByRole("listbox"));
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    cleanup();
    media.mockImplementation(() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
    const calls = setup();
    expect(document.activeElement).toBe(screen.getByRole("listbox"));
    key("ArrowDown");
    key("Enter");
    expect(calls[0]).toEqual(["choose", "todo"]);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    cleanup();
    setup({ typed: "D" });
    expect(document.activeElement).toBe(field());
  });
});
