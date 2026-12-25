// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ProposedTable } from "../workspace/api.ts";
import { NewTable, wrongCount } from "./NewTable.tsx";

/** A new database on chat's card (decision 0158): what it will hold, as it will be shown, and a count that can be trusted. */
afterEach(cleanup);
const TABLE: ProposedTable = {
  titleColumn: "Name",
  columns: [
    { name: "City", type: "text" },
    { name: "Score", type: "number", format: "plain" },
    { name: "Share", type: "number", format: "percent" },
    { name: "Joined", type: "date" },
    { name: "Active", type: "checkbox" },
    { name: "Stage", type: "select" },
    { name: "Site", type: "url" },
  ],
  rows: [
    { title: "Ada", values: ["Oslo", 3, 0.45, "2026-01-05", true, "Done", "https://example.test/a"] },
    { title: "", values: [null, null, null, null, false, null, null] },
  ],
  count: 100,
};
const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map((c) => c.textContent);

describe("positive", () => {
  it("names each column with its type, shows the first rows by their names, and counts them all", () => {
    render(<NewTable table={TABLE} wrong={null} />);
    const table = screen.getByRole("table", { name: "100 rows: the first 2 are shown" });
    expect(within(table).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["Name The row's title", "City Text", "Score Number", "Share Number", "Joined Date", "Active Checkbox", "Stage Select", "Site Web address"]);
    expect(within(table).getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["Ada", "Untitled"]);
    const [, first] = within(table).getAllByRole("row");
    expect(cells(first!)).toEqual(["Oslo", "3", "45%", expect.stringContaining("2026"), expect.any(String), "Done", expect.stringContaining("example.test/a")]);
    expect(screen.queryByText(/You asked for/)).toBeNull();
  });

  it("says when there aren't as many rows as were asked for", () => {
    render(<NewTable table={{ ...TABLE, count: 3 }} wrong={100} />);
    expect(screen.getByText("You asked for 100 rows. This has 3.")).toBeTruthy();
  });

  it("reads the one number of rows a message asks for", () => {
    for (const [asked, wanted] of [["make 100 rows", 100], ["100 rows of people", 100], ["a table with 1 row", 1], ["exactly 1,000 rows, please", 1_000], ["(50 ROWS)", 50], ["a table.\n20 rows", 20], ["a table of planets. 20 rows", 20], ["name, city, 30 rows", 30], ["give me 5 rows", 5], ["with 8 rows total", 8]] as const) expect(wrongCount(asked, 7), asked).toBe(wanted);
  });
});

describe("negative", () => {
  it("says nothing where the count is right, where none was asked for, or where it isn't clear", () => {
    expect(wrongCount("make 100 rows", 100)).toBeNull();
    for (const asked of ["", "a table of people", "10 customers", "ages 20 to 60", "10 rows for Oslo and 20 rows for Bergen", "rows 100", "100 columns", "100 rowsers"]) expect(wrongCount(asked, 7), asked).toBeNull();
  });

  it("says nothing of a range, rows for each of something, or rows they have", () => {
    for (const asked of ["between 10 and 20 rows", "10 to 20 rows", "10–20 rows", "10 - 20 rows", "10, 20 rows", "10 or 20 rows", "100 rows max", "100 rows (maximum)", "100 rows at most", "100 rows or fewer", "a maximum of 100 rows", "a limit of 100 rows", "max. 100 rows", "max: 100 rows", "up to about 100 rows", "no more than about 50 rows", "minimum 10 rows", "with 1 row per employee, 12 employees", "make 1 row for each planet", "10 people with 1 row each", "The last one had 3 rows, make it 10", "Split my 40 rows into a database by city"]) expect(wrongCount(asked, 7), asked).toBeNull();
  });

  it("says nothing where the number is only a limit", () => {
    for (const limit of ["up to", "At most", "at least", "no more than", "more than", "fewer than", "less than", "over", "under", "max", "maximum"]) expect(wrongCount(`a table, ${limit} 100 rows`, 7), limit).toBeNull();
  });
});

describe("edge cases", () => {
  it("takes a number whole, or not at all", () => {
    for (const asked of ["1.5 rows", "v2-10 rows", "1234567 rows", "a100 rows", "12,34 rows"]) expect(wrongCount(asked, 7), asked).toBeNull();
    // Long text full of near misses is read quickly.
    const start = performance.now();
    for (const text of ["up to 1,000 ", "a", " ", "1", "make 1 row ", "1 rows, ("]) expect(wrongCount(text.repeat(5_000), 7)).toBeNull();
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("shows a table without rows, of one row, all of a few, and one with no other column", () => {
    const { rerender } = render(<NewTable table={{ ...TABLE, rows: [], count: 0 }} wrong={null} />);
    expect(screen.getByRole("table", { name: "No rows yet" })).toBeTruthy();
    rerender(<NewTable table={{ ...TABLE, rows: TABLE.rows.slice(0, 1), count: 1 }} wrong={2} />);
    expect(screen.getByRole("table", { name: "1 row" })).toBeTruthy();
    expect(screen.getByText("You asked for 2 rows. This has 1.")).toBeTruthy();
    rerender(<NewTable table={{ titleColumn: "Fruit", columns: [], rows: [{ title: "Fig", values: [] }], count: 1 }} wrong={1_000} />);
    expect(screen.queryAllByRole("cell")).toEqual([]);
    expect(screen.getByText(/You asked for 1.?000 rows/)).toBeTruthy();
  });

  it("can be reached and scrolled with the keyboard, under a name", () => {
    render(<NewTable table={TABLE} wrong={null} />);
    const scroll = screen.getByRole("group", { name: "What the database will hold" });
    expect(scroll.getAttribute("tabindex")).toBe("0");
    // The count stays in sight while the rows scroll.
    expect(scroll.contains(screen.getByText("100 rows: the first 2 are shown"))).toBe(false);
  });
});
