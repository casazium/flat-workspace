// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tabTitle, useTabTitle } from "./tabTitle.ts";

const Titled = ({ what }: { what: string | null }) => {
  useTabTitle(what);
  return null;
};
beforeEach(() => void (document.title = "before"));
afterEach(cleanup);

describe("positive", () => {
  it("says what is open, then the app", () => {
    expect(tabTitle("Launch plan")).toBe("Launch plan · Decklepad");
  });

  it("follows what is open", () => {
    const { rerender } = render(<Titled what="One" />);
    expect(document.title).toBe("One · Decklepad");
    rerender(<Titled what="Two" />);
    expect(document.title).toBe("Two · Decklepad");
  });
});

describe("negative", () => {
  it("is the app's name alone for nothing, and for spaces", () => {
    expect([tabTitle(null), tabTitle(""), tabTitle(" \n ")]).toEqual(["Decklepad", "Decklepad", "Decklepad"]);
  });
});

describe("edge cases", () => {
  it("leaves nothing of a page behind once it isn't drawn", () => {
    const { unmount } = render(<Titled what="Salaries" />);
    unmount();
    expect(document.title).toBe("Decklepad");
  });

  it("goes back to the app's name when what is open has none", () => {
    const { rerender } = render(<Titled what="Salaries" />);
    rerender(<Titled what={null} />);
    expect(document.title).toBe("Decklepad");
  });

  it("keeps a long title and any script whole", () => {
    const long = `会議 🗓️ ${"x".repeat(2000)}`;
    render(<Titled what={long} />);
    expect(document.title).toBe(`${long} · Decklepad`);
  });
});
