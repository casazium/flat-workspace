// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { icon } from "../install/icons.ts";
import { PRODUCT_MARK } from "../install/names.ts";
import { Brand } from "./Brand.tsx";
import { Icon, ICONS } from "./Icon.tsx";

/** Icons and the product's mark (decision 0126). */
afterEach(cleanup);
const svg = () => document.querySelector("svg")!;

describe("positive", () => {
  it.each(ICONS)("draws %s in the colour of the text beside it", (name) => {
    render(<Icon name={name} />);
    expect(svg().getAttribute("stroke")).toBe("currentColor");
    expect(svg().querySelectorAll("path, circle").length).toBeGreaterThan(0);
  });

  it("names the product beside its mark", () => {
    render(<Brand />);
    expect(screen.getByText("Decklepad").tagName).toBe("P");
    expect(svg().querySelectorAll(".mark")).toHaveLength(PRODUCT_MARK.length);
  });
});

describe("negative", () => {
  it("says nothing to a screen reader, so a button's name is its words alone", () => {
    render(
      <button type="button">
        <Icon name="table" /> Table
      </button>,
    );
    expect(screen.getByRole("button", { name: "Table" })).toBeTruthy();
    expect(svg().getAttribute("aria-hidden")).toBe("true");
    expect(svg().getAttribute("focusable")).toBe("false");
  });
});

describe("edge cases", () => {
  it("fills a star that's on, and only then", () => {
    render(<Icon name="star" filled />);
    expect(svg().getAttribute("fill")).toBe("currentColor");
    cleanup();
    render(<Icon name="star" />);
    expect(svg().getAttribute("fill")).toBe("none");
  });

  it("every icon stays inside its square, and so does the mark", () => {
    for (const name of ICONS) {
      render(<Icon name={name} />);
      for (const c of document.querySelectorAll("circle")) for (const a of ["cx", "cy"]) expect(Number(c.getAttribute(a))).toBeLessThanOrEqual(14.8);
      cleanup();
    }
    for (const b of PRODUCT_MARK) expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= 1 && b.y + b.h <= 1).toBe(true);
    // The installed app's icon is still drawn from the same mark.
    expect(icon(16).subarray(1, 4).toString()).toBe("PNG");
  });
});
