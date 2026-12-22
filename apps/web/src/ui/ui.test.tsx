// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { icon } from "../install/icons.ts";
import { PRODUCT_MARK } from "../install/names.ts";
import { Brand } from "./Brand.tsx";
import { Icon, ICONS } from "./Icon.tsx";

/** Icons and the product's mark (decision 0126). */
afterEach(cleanup);
/** Where a path goes, in the commands our icons use. */
function points(d: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let [x, y, sx, sy] = [0, 0, 0, 0];
  for (const [, c, rest] of d.matchAll(/([a-zA-Z])([^a-zA-Z]*)/g)) {
    const n = [...rest!.matchAll(/-?(?:\d+\.\d+|\.\d+|\d+)/g)].map((m) => Number(m[0]));
    const relative = c === c!.toLowerCase();
    const size = { m: 2, l: 2, h: 1, v: 1, a: 7, z: 0 }[c!.toLowerCase()];
    if (size === undefined) throw new Error(`a command this test can't follow: ${c}`);
    if (size === 0) [x, y] = [sx, sy];
    for (let i = 0; size > 0 && i < n.length; i += size) {
      const [a, b] = size === 1 ? (c!.toLowerCase() === "h" ? [n[i]!, relative ? 0 : y] : [relative ? 0 : x, n[i]!]) : [n[i + size - 2]!, n[i + size - 1]!];
      [x, y] = relative ? [x + a, y + b] : [a, b];
      if (c!.toLowerCase() === "m" && i === 0) [sx, sy] = [x, y];
      out.push([x, y]);
    }
  }
  return out;
}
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
      const at = [...svg().querySelectorAll("path")].flatMap((p) => points(p.getAttribute("d")!));
      for (const c of svg().querySelectorAll("circle")) for (const by of [-1.2, 1.2]) at.push([Number(c.getAttribute("cx")) + by, Number(c.getAttribute("cy")) + by]);
      expect(at.length, name).toBeGreaterThan(1);
      // Half the line's width stays inside too.
      for (const [x, y] of at) expect(Math.min(x, y) >= 0.75 && Math.max(x, y) <= 15.25, `${name} at ${x} ${y}`).toBe(true);
      cleanup();
    }
    for (const b of PRODUCT_MARK) expect(b.x >= 0 && b.y >= 0 && b.x + b.w <= 1 && b.y + b.h <= 1).toBe(true);
    // The installed app's icon is still drawn from the same mark.
    expect(icon(16).subarray(1, 4).toString()).toBe("PNG");
  });
});
