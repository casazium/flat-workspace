// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChatDemo } from "./ChatDemo.tsx";

afterEach(cleanup);
const page = () => screen.getByTestId("demo-page");
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const buttons = () => screen.getAllByRole("button").map((b) => b.textContent);

describe("positive", () => {
  it("puts the proposal on the page once Apply is pressed, and says so", () => {
    render(<ChatDemo />);
    press("Apply");
    expect(within(page()).getByRole("heading", { name: "Next steps" })).toBeTruthy();
    expect(within(page()).getByText("Agree the launch date")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Applied to the page.");
    expect(buttons()).toEqual(["Start again"]);
  });
});

describe("negative", () => {
  it("changes nothing before Apply", () => {
    render(<ChatDemo />);
    expect(within(page()).queryByText("Next steps")).toBeNull();
    expect(page().textContent).not.toContain("Agree the launch date");
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("leaves the page as it was when discarded", () => {
    render(<ChatDemo />);
    const before = page().textContent;
    press("Discard");
    expect(page().textContent).toBe(before);
    expect(screen.getByRole("status").textContent).toBe("Discarded. The page is as it was.");
  });
});

describe("edge cases", () => {
  it("adds to the page exactly what the card showed, heading and all", () => {
    render(<ChatDemo />);
    const card = document.querySelector(".demo-card")!;
    const lines = (within: Element) => ["Next steps", ...[...within.querySelectorAll("li")].map((li) => li.textContent)].filter((line) => within.textContent!.includes(line!));
    const shown = lines(card);
    expect(shown).toHaveLength(4);
    press("Apply");
    expect(lines(document.querySelector(".demo-added")!)).toEqual(shown);
  });

  it("starts again after either choice, as often as you like", () => {
    render(<ChatDemo />);
    const before = page().textContent;
    for (const choice of ["Apply", "Discard", "Apply"]) {
      press(choice);
      press("Start again");
      expect(page().textContent).toBe(before);
      expect(buttons()).toEqual(["Apply", "Discard"]);
    }
  });

  it("keeps the keyboard's place when its button goes, and takes no focus as the page opens", () => {
    render(<ChatDemo />);
    expect(document.activeElement).toBe(document.body);
    press("Apply");
    expect(document.activeElement?.textContent).toBe("Start again");
    press("Start again");
    expect(document.activeElement?.textContent).toBe("Apply");
  });
});
