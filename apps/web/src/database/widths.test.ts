// @vitest-environment happy-dom
import type { Property } from "@workspace/schema";
import { describe, expect, it, vi } from "vitest";
import { newProperty, type DatabaseRow } from "../rows/databases.ts";
import type { Computed } from "./computed.ts";
import { COLUMN_WIDTH, PHONE_TITLE_WIDTH, TITLE_WIDTH } from "./grid.ts";
import { PEOPLE, PROPS } from "./testing.tsx";
import { BESIDE_TITLE, bounded, cutOff, drawnWidth, fitTitleWidth, fitWidth, MAX_WIDTH, MIN_TITLE_WIDTH, MIN_WIDTH, shownText, textMeasure, withChanges, type Fonts } from "./widths.ts";

/** How wide a column is drawn, and the width that shows what it holds (decision 0161). */
const row = (cells: Record<string, unknown>, unconverted: Record<string, unknown> = {}) => ({ id: "r_1", title: "Row", cells, unconverted }) as unknown as DatabaseRow;
const fonts: Fonts = { cell: "cell", chip: "chip", heading: "heading" };
/** Ten pixels a letter in a cell, five in a chip, one in a heading. */
const measure = (text: string, font: string) => text.length * (font === "cell" ? 10 : font === "chip" ? 5 : 1);
const relation = { ...newProperty("p_rel0000000000000000000", "Project", "text"), type: "relation", targetDatabaseId: "d_2" } as unknown as Property;
const formula = { ...newProperty("p_for0000000000000000000", "Total", "text"), type: "formula" } as unknown as Property;
const computed = { links: () => [{ edgeId: "e_1", id: "r_2", title: "Launch" }, { edgeId: "e_2", id: "r_3", title: "" }], text: () => "twelve", cell: () => undefined } as unknown as Computed;

describe("positive", () => {
  it("draws a column as wide as its view says, and the usual width without one", () => {
    expect(drawnWidth(PROPS.text.id, {}, 1_000, false)).toBe(COLUMN_WIDTH);
    expect(drawnWidth("title", {}, 1_000, false)).toBe(TITLE_WIDTH);
    expect(drawnWidth(PROPS.text.id, { [PROPS.text.id]: 333 }, 1_000, false)).toBe(333);
    expect(drawnWidth("title", { title: 500 }, 1_000, false)).toBe(500);
  });

  it("changes widths, and takes one away for null", () => {
    expect(withChanges({ a: 1, b: 2 }, { b: 3, c: 4, a: null })).toEqual({ b: 3, c: 4 });
  });

  it("reads each type's cell as the table shows it", () => {
    const cells = { [PROPS.text.id]: "Call back", [PROPS.number.id]: 1250.5, [PROPS.select.id]: "o_done", [PROPS.multi.id]: ["o_red", "o_gone"], [PROPS.person.id]: "u_lin", [PROPS.checkbox.id]: true, [PROPS.url.id]: "https://example.com" };
    const shown = (p: Property) => shownText(p, row(cells), PEOPLE, computed);
    expect(shown(PROPS.text)).toEqual({ pieces: ["Call back"], chips: false });
    expect(shown(PROPS.number)).toEqual({ pieces: ["1,250.5"], chips: false });
    expect(shown(PROPS.select)).toEqual({ pieces: ["Done"], chips: true });
    expect(shown(PROPS.person)).toEqual({ pieces: ["Lin"], chips: false });
    expect(shown(PROPS.url)).toEqual({ pieces: ["https://example.com"], chips: false });
    expect(shown(PROPS.checkbox)).toEqual({ pieces: [], chips: false });
    expect(shown(PROPS.date)).toEqual({ pieces: [], chips: false });
    expect(shown(relation)).toEqual({ pieces: ["Launch", "Untitled"], chips: true });
    expect(shown(formula)).toEqual({ pieces: ["twelve"], chips: false });
  });

  it("fits the longest value, or the name where that is longer", () => {
    const rows = ["short", "a much longer value", "mid"].map((t) => row({ [PROPS.text.id]: t }));
    const fit = fitWidth(PROPS.text, rows, PEOPLE, null, fonts, measure);
    expect(fit).toBeGreaterThanOrEqual(190 + 17);
    expect(fit).toBeLessThan(190 + 30);
    const named = { ...PROPS.text, name: "n".repeat(300) };
    expect(fitWidth(named, rows, PEOPLE, null, fonts, measure)).toBeGreaterThanOrEqual(300 + 17);
    // Chips are padded, with a space between: two of them take more than their letters.
    const both = { ...PROPS.multi, options: [{ id: "o_red", name: "Red".repeat(5) }, { id: "o_blue", name: "Blue".repeat(5) }] } as Property;
    expect(fitWidth(both, [row({ [PROPS.multi.id]: ["o_red", "o_blue"] })], PEOPLE, null, fonts, measure)).toBe(75 + 100 + 2 * 12 + 4 + 18);
    expect(fitTitleWidth(["Ada", "Grace Hopper, Rear Admiral"], 90, "cell", measure)).toBe(260 + 92);
  });
});

describe("negative", () => {
  it("draws the usual width for a number no column could have", () => {
    for (const width of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(bounded(PROPS.text.id, width)).toBe(COLUMN_WIDTH);
      expect(bounded("title", width)).toBe(TITLE_WIDTH);
    }
    // Nothing every object has is taken for a width.
    expect(drawnWidth("constructor", {}, 1_000, false)).toBe(COLUMN_WIDTH);
  });

  it("shows what a cell keeps from before its type changed, and what it can't yet read", () => {
    const kept = row({}, { [PROPS.number.id]: { value: "forty", property: PROPS.text } });
    expect(shownText(PROPS.number, kept, PEOPLE, null)).toEqual({ pieces: ["forty"], chips: false });
    expect(shownText(PROPS.number, row({ [PROPS.number.id]: "forty" }), PEOPLE, null)).toEqual({ pieces: ["forty"], chips: false });
    expect(shownText(PROPS.number, row({ [PROPS.number.id]: { a: 1 } }), PEOPLE, null)).toEqual({ pieces: ['{"a":1}'], chips: false });
    expect(shownText(relation, row({}), PEOPLE, null)).toEqual({ pieces: ["—"], chips: false });
  });

  it("measures roughly where the browser gives no canvas, rather than failing", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    expect(textMeasure()("abcd", "14px sans-serif")).toBe(32);
    vi.restoreAllMocks();
  });
});

describe("edge cases", () => {
  it("keeps every width between its bounds", () => {
    expect([MIN_WIDTH - 1, MIN_WIDTH, MAX_WIDTH, MAX_WIDTH + 1, -5, 100.4].map((w) => bounded(PROPS.text.id, w))).toEqual([MIN_WIDTH, MIN_WIDTH, MAX_WIDTH, MAX_WIDTH, MIN_WIDTH, 100]);
    expect([MIN_TITLE_WIDTH - 1, MIN_TITLE_WIDTH].map((w) => bounded("title", w))).toEqual([MIN_TITLE_WIDTH, MIN_TITLE_WIDTH]);
    // Stored by an app with wider bounds, it is drawn within these.
    expect(drawnWidth(PROPS.text.id, { [PROPS.text.id]: 10_000 }, 1_000, false)).toBe(MAX_WIDTH);
    expect(drawnWidth(PROPS.text.id, { [PROPS.text.id]: 1 }, 1_000, false)).toBe(MIN_WIDTH);
  });

  it("always leaves room beside the names, down to their least width", () => {
    expect(drawnWidth("title", { title: 800 }, 600, false)).toBe(600 - BESIDE_TITLE);
    expect(drawnWidth("title", { title: 800 }, 920, false)).toBe(800);
    expect(drawnWidth("title", {}, 300, false)).toBe(180);
    expect(drawnWidth("title", { title: 800 }, 100, false)).toBe(MIN_TITLE_WIDTH);
  });

  it("keeps the names' column on a phone, and no other wider than fits beside it", () => {
    expect(drawnWidth("title", { title: 600 }, 390, true)).toBe(PHONE_TITLE_WIDTH);
    expect(drawnWidth(PROPS.text.id, { [PROPS.text.id]: 700 }, 390, true)).toBe(390 - PHONE_TITLE_WIDTH);
    expect(drawnWidth(PROPS.text.id, { [PROPS.text.id]: 90 }, 390, true)).toBe(90);
    expect(drawnWidth(PROPS.text.id, { [PROPS.text.id]: 700 }, 160, true)).toBe(MIN_WIDTH);
    // One nobody has widened is as it was before there were widths.
    expect(drawnWidth(PROPS.text.id, {}, 300, true)).toBe(COLUMN_WIDTH);
  });

  it("fits a column with no rows to its name, and a very long value to the widest there is, without measuring all of it", () => {
    expect(fitWidth(PROPS.text, [], PEOPLE, null, fonts, measure)).toBe(MIN_WIDTH);
    const lengths: number[] = [];
    const watched = (text: string, font: string) => (lengths.push(text.length), measure(text, font));
    expect(fitWidth(PROPS.text, [row({ [PROPS.text.id]: "x".repeat(100_000) })], PEOPLE, null, fonts, watched)).toBe(MAX_WIDTH);
    expect(fitTitleWidth(["x".repeat(2_000)], 0, "cell", watched)).toBe(MAX_WIDTH);
    expect(Math.max(...lengths)).toBeLessThan(1_000);
    expect(fitTitleWidth([], 0, "cell", measure)).toBe(MIN_TITLE_WIDTH);
  });

  it("gives a cell's whole text only when some of it is cut off, by the cell or by what clips inside it", () => {
    const cell = (html: string, cut?: string) => {
      const el = document.createElement("div");
      el.innerHTML = html;
      for (const part of [el, ...el.querySelectorAll<HTMLElement>("*")]) {
        Object.defineProperty(part, "clientWidth", { value: 100 });
        Object.defineProperty(part, "scrollWidth", { value: (cut === undefined ? part === el : part.matches(cut)) ? 101 : 100 });
      }
      return el;
    };
    expect(cutOff(cell("Call back"))).toBe("Call back");
    expect(cutOff(cell("Call back", "p"))).toBeNull();
    expect(cutOff(cell('<span class="chips"><span class="chip">Red</span><span class="chip">Blue</span></span>', ".chips"))).toBe("Red, Blue");
    expect(cutOff(cell('<span class="row-title">Ada</span><button>Open</button>', ".row-title"))).toBe("Ada");
    expect(cutOff(cell('<a href="#">https://example.com</a>', "a"))).toBe("https://example.com");
    expect(cutOff(cell("  "))).toBeNull();
  });
});
