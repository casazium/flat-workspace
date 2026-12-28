import { describe, expect, it } from "vitest";
import { rowsAreMissing, rowsAsked, rowsMissing } from "./rows.ts";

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
    ["a table of exactly 20 books", 20],
    ["a 20-row table of books", 20],
    ["List 20 books in a table", 20],
    ["Put 20 famous old books into a new database", 20],
    ["a database that contains 20 books", 20],
    ["a table of all 50 states", 50],
    ["a table of 20 books, each with title and author", 20],
    ["5 colours and 10 rows in a table", 10],
    ["Create a database of 20 sample books on this page", 20],
    ["Here is what I need: a database of 20 sample books with only title and author", 20],
    ["a table of 20 sample customers, no duplicates", 20],
    ["a table of 20 books from the 1990s", 20],
    ["a table holding 20 dummy books", 20],
  ])("%s", (message, rows) => expect(rowsAsked(message)).toBe(rows));

  it("reads numbers in words", () => {
    for (const [words, rows] of [["five", 5], ["twelve", 12], ["Twenty", 20], ["twenty-five", 25], ["a dozen", 12], ["one hundred", 100]] as const) expect(rowsAsked(`a table of ${words} plants`)).toBe(rows);
  });

  it("counts the missing rows, and tells the model", () => {
    expect(rowsMissing("a table of 20 books", 19)).toBe(1);
    expect(rowsAreMissing(19, 1)).toMatch(/has 19 rows, and the person asked for 20\..* and 1 more\./);
    expect(rowsAreMissing(96, 4)).toMatch(/has 96 rows, .* asked for 100\..* and 4 more\./);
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
    "a table, around 20 rows",
    "a table, roughly 20 rows",
    "a table, approximately 20 rows",
    "a table with up to 20 books",
    "a table with over 20 books",
    "a table with under 20 books",
    "a table of ~20 books",
    "a table of ten to fifteen books",
    "10-15 rows in a table",
    "a table of 10 books at most",
    "a table of 10 books maximum",
    "a table of 10 good books or more",
    "a table of 10 books, actually 12",
    "a table of 10 books, no, make it 12",
    "a table of 20 or more books",
  ])("no exact number: %s", (message) => expect(rowsAsked(message)).toBeNull());

  it.each([
    "20 sample books",
    "a table with 5 columns",
    "a table with 5 more columns",
    "10 authors and their records, as a table",
    "a table of 20 years of rainfall",
    "a table of 20% discounts",
    "a table of the 20th century",
    "a table with 100 dollar prices",
    "a table of 5-star hotels",
    "a table with 3.5 stars",
    "a table with 1,000 rows",
  ])("a number that isn't one of rows: %s", (message) => expect(rowsAsked(message)).toBeNull());

  it.each([
    "a table with 10 rows including the header",
    "a table with 10 rows, counting the header row",
    "Put these 20 records in a table but skip duplicates",
    "Make a table of the 12 rows on this page",
    "Make a table with 12 books, except the last two",
    "a table from the 200 records, leaving out the cancelled ones",
    "a table of my 20 customers",
    "Put our 20 best customers in a table",
    "a table of 20 books from the list below",
    "a table with 20 books, only the good ones",
    "a table with the 20 books I pasted",
    "a table of the 10 tasks from the meeting notes",
    "a table for the 12 clients on the Clients page",
    "a table with 10 rows, header included",
    "a table with 10 sample rows including the header",
  ])("rows that are there already, or some left out: %s", (message) => expect(rowsAsked(message)).toBeNull());

  it("asks for nothing where the number was no count of rows, or that many are there", () => {
    for (const [message, has] of [["a table of 5 fruits and 5 vegetables", 10], ["a table of tasks with 5 stages", 8], ["a table with 12 weeks of 3 sessions", 36], ["a table of 20 books", 20], ["a table of 20 books", 21], ["a table of 20 books", 5], ["a table of books", 3]] as const) expect(rowsMissing(message, has)).toBe(0);
  });

  it.each(["a database of 20 books and a table of authors", "a table of 20 books and another database", "two tables of 20 books", "tables of 20 books", "a table with 20 books per genre", "a table of 50 states with 3 rows each", "Add 5 more rows to the table", "a table with 20 books and 10 films in 30 rows"])("not one new table: %s", (message) =>
    expect(rowsAsked(message)).toBeNull(),
  );
});

describe("edge cases", () => {
  it("takes 5 rows to 200", () => {
    for (const [n, rows] of [[0, null], [1, null], [4, null], [5, 5], [200, 200], [201, null], [999, null]] as const) expect(rowsAsked(`a table with ${n} rows`)).toBe(rows);
  });

  it("asks for a fifth of the rows at most, and for one of a few", () => {
    for (const [asked, has, missing] of [[5, 4, 1], [5, 3, 0], [9, 8, 1], [9, 7, 0], [10, 8, 2], [10, 7, 0], [20, 16, 4], [20, 15, 0], [200, 160, 40], [200, 159, 0]] as const) expect(rowsMissing(`a table with ${asked} rows`, has)).toBe(missing);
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
