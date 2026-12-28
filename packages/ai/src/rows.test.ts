import { describe, expect, it } from "vitest";
import { rowsAreOff, rowsAsked } from "./rows.ts";

/** How many rows a person asks a new table to have (decision 0179). */
describe("positive", () => {
  it.each([
    ["Create a database of 20 sample books with title, author, year and rating.", 20],
    ["create a sample database of 100 customers with name, city, plan and monthly spend", 100],
    ["Make a table with 12 rows of rainfall", 12],
    ["Make a table with 12 rows, one for each month", 12],
    ["Make a table with 4 columns and 10 rows", 10],
    ["Make a database called Books with 30 sample entries", 30],
    ["Give me 15 made-up customers in a table", 15],
    ["Make a table of the top 10 films", 10],
    ["a spreadsheet listing the 7 longest rivers", 7],
    ["Create a table with 20 books, published between 1900 and 2000, rated 1 to 5", 20],
    ["Create a database with 50 fictional employees and 5 columns", 50],
  ])("%s", (message, rows) => expect(rowsAsked(message)).toBe(rows));

  it("reads numbers in words", () => {
    for (const [words, rows] of [["two", 2], ["twelve", 12], ["Twenty", 20], ["twenty-five", 25], ["a dozen", 12], ["one hundred", 100]] as const) expect(rowsAsked(`a table of ${words} plants`)).toBe(rows);
  });

  it("tells the model how many it has, and how many are missing or too many", () => {
    expect(rowsAreOff(19, 20)).toMatch(/has 19 rows, and the person asked for 20\..* and 1 more\./);
    expect(rowsAreOff(1, 3)).toMatch(/has 1 row, .* and 2 more\./);
    expect(rowsAreOff(22, 20)).toMatch(/ less 2\./);
  });
});

describe("negative", () => {
  it.each([
    "a table of books",
    "a table of about 20 books",
    "a table with at least 10 rows",
    "a table with 5 or 6 rows",
    "a table of 20-30 books",
    "a table of 20 to 30 books",
    "a table with between 10 and 20 rows",
    "a table of 20+ books",
    "a table with 20 or so books",
    "a table of 20 or more books",
  ])("no exact number: %s", (message) => expect(rowsAsked(message)).toBeNull());

  it.each([
    "20 sample books",
    "a table with 5 columns",
    "a table with 5 more columns",
    "a table of 20 years of rainfall",
    "a table of 20% discounts",
    "a table of the 20th century",
    "a table with 100 dollar prices",
    "a table of 5-star hotels",
    "a table with 3.5 stars",
    "a table with 1,000 rows",
  ])("a number that isn't one of rows: %s", (message) => expect(rowsAsked(message)).toBeNull());

  it.each(["two tables of 20 books", "tables of 20 books", "a table with 20 books per genre", "a table of 50 states with 3 rows each", "Add 5 more rows to the table", "a table with 20 books and 10 films in 30 rows"])("not one new table: %s", (message) =>
    expect(rowsAsked(message)).toBeNull(),
  );
});

describe("edge cases", () => {
  it("takes 2 rows to 200", () => {
    for (const [n, rows] of [[0, null], [1, null], [2, 2], [200, 200], [201, null], [999, null]] as const) expect(rowsAsked(`a table with ${n} rows`)).toBe(rows);
  });

  it("copes with nothing, other scripts, lines and spaces, and the same number said twice", () => {
    expect(rowsAsked("")).toBeNull();
    expect(rowsAsked("une table de 20 livres")).toBeNull();
    expect(rowsAsked("本20冊の表")).toBeNull();
    expect(rowsAsked("a  table\nof\t20 books, 20 rows")).toBe(20);
  });

  it("reads only the start of a long message, and is quick with any", () => {
    expect(rowsAsked(`${"x".repeat(4_000)} a table of 20 books`)).toBeNull();
    const at = performance.now();
    for (const piece of ["table ", "20 ", "20 a ", "a ", "table of ", "a hundred ", "one for each ", "table with a "]) rowsAsked(`a table ${piece.repeat(100_000 / piece.length)}`);
    expect(performance.now() - at).toBeLessThan(500);
  });
});
