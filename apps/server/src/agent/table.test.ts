import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_CSV, MAX_TABLE_COLUMNS, MAX_TABLE_ROWS, propertyOf, readTable, TableProblem } from "./table.ts";

/** A model's CSV as a table (decision 0158): read whole, mended where its meaning is plain, or refused with what to mend. */
const refusal = (csv: unknown): string => {
  try {
    readTable(csv);
  } catch (error) {
    expect(error).toBeInstanceOf(TableProblem);
    return (error as TableProblem).message;
  }
  throw new Error("it was read");
};
const lines = (...l: string[]) => l.join("\n");
const rowsOf = (n: number, row = (i: number) => `Name ${i},${i}`) => lines("Name,N", ...Array.from({ length: n }, (_, i) => row(i)));
const types = (csv: string) => readTable(csv).columns.map((c) => c.type);

describe("positive", () => {
  it("reads names, types and values, the first column naming the rows", () => {
    expect(readTable(lines("Name,Age,Joined,Active,Site,Share,City", 'Ada,36,2026-01-05,yes,https://example.test/a,45%,Oslo', 'Bo,41,2026-02-01,no,https://example.test/b,12.5%,"Bergen, Vest"'))).toEqual({
      titleColumn: "Name",
      columns: [
        { name: "Age", type: "number", format: "plain" },
        { name: "Joined", type: "date" },
        { name: "Active", type: "checkbox" },
        { name: "Site", type: "url" },
        { name: "Share", type: "number", format: "percent" },
        { name: "City", type: "text" },
      ],
      rows: [
        { title: "Ada", values: [36, "2026-01-05", true, "https://example.test/a", 0.45, "Oslo"] },
        { title: "Bo", values: [41, "2026-02-01", false, "https://example.test/b", 0.125, "Bergen, Vest"] },
      ],
    });
  });

  it("finds a select where values repeat", () => {
    const table = readTable(lines("Name,Gender", "A,Female", "B,Male", "C,Female", "D,Male"));
    expect(table.columns).toEqual([{ name: "Gender", type: "select", options: ["Female", "Male"] }]);
    expect(table.rows.map((r) => r.values)).toEqual([["Female"], ["Male"], ["Female"], ["Male"]]);
  });

  it("makes a stage column a select though no value repeats, whatever its letters' case", () => {
    for (const name of ["Status", "STAGE", "priority", "Type", "Category"]) {
      expect(readTable(lines(`Task,${name}`, "A,To do", "B,Doing", "C,"))).toMatchObject({ columns: [{ name, type: "select", options: ["To do", "Doing"] }], rows: [{ values: ["To do"] }, { values: ["Doing"] }, { values: [null] }] });
    }
    expect(types(lines("Task,Owner", "A,Ann", "B,Bob"))).toEqual(["text"]);
  });

  it("keeps versions and codes as they are written, and never names the rows by them", () => {
    const table = readTable(lines("ID,Name,Version,Zip", "10001,a,1.9,90210", "10002,b,1.10,10001"));
    expect(table).toMatchObject({ titleColumn: "Name", columns: [{ name: "ID", type: "text" }, { name: "Version", type: "text" }, { name: "Zip", type: "text" }], rows: [{ title: "a", values: ["10001", "1.9", "90210"] }, { title: "b", values: ["10002", "1.10", "10001"] }] });
    for (const name of ["Section", "Python", "Version Number"]) expect(readTable(lines(`Name,${name}`, "a,1.9", "b,1.10")).rows[1]!.values, name).toEqual(["1.10"]);
    expect(readTable(lines("Name,Phone Number", "a,5551234567", "b,5559876543")).columns[0]!.type).toBe("text");
    expect(types(lines("Name,Price,Weight", "a,1.50,12.5", "b,2.25,3.10"))).toEqual(["number", "number"]);
    // Amounts and ratings are still numbers, though they could be codes or versions by their look alone.
    expect(types(lines("Name,Income,Rating", "a,52000,4.5", "b,48000,3.8"))).toEqual(["number", "number"]);
  });

  it("mends a code fence, a byte order mark, blank lines at either end and spaces around quotes", () => {
    const plain = readTable(lines("Name,Address", 'Ann,"12 Main St, Springfield"', 'Bob,"Say ""hi"""'));
    expect(plain.rows[0]).toEqual({ title: "Ann", values: ["12 Main St, Springfield"] });
    expect(plain.rows[1]).toEqual({ title: "Bob", values: ['Say "hi"'] });
    const spaced = lines("Name, Address", 'Ann, "12 Main St, Springfield" ', '"Bob" ,\t"Say ""hi"""');
    for (const csv of [spaced, `\n\n${spaced}\n \n\n`, `\`\`\`csv\n${spaced}\n\`\`\``, `\`\`\`\n${spaced}\n\`\`\`\n`, `\`\`\`csv\n${spaced}`, `\uFEFF${spaced}`, spaced.replaceAll("\n", "\r\n"), spaced.replaceAll("\n", "\r")]) expect(readTable(csv), JSON.stringify(csv)).toEqual(plain);
  });

  it("reads line breaks written as two characters, where there are no real ones", () => {
    const whole = readTable("Name,City\nAnn,Oslo\nBob,Bergen");
    for (const csv of ["Name,City\\nAnn,Oslo\\nBob,Bergen", "Name,City\\r\\nAnn,Oslo\\r\\nBob,Bergen\\n", "```csv\\nName,City\\nAnn,Oslo\\nBob,Bergen\\n```", "Name,City\\nAnn,Oslo\\nBob,Bergen\n"]) expect(readTable(csv), csv).toEqual(whole);
    // Otherwise they are the value's own, and one that would break a row in two is refused.
    expect(readTable("Path,N\nC:\\new,1").rows[0]!.title).toBe("C:\\new");
    expect(refusal("Path,C:\\new")).toMatch(/row 1 after the column names has 1 values/);
  });

  it("names the rows by the first column of text where the first column isn't words", () => {
    expect(readTable(lines("ID,Name,City", "1,Ann,Oslo", "2,Bob,Bergen"))).toMatchObject({ titleColumn: "Name", columns: [{ name: "ID" }, { name: "City" }], rows: [{ title: "Ann", values: ["1", "Oslo"] }, { title: "Bob", values: ["2", "Bergen"] }] });
    // Names that repeat enough to look like choices are still the names; a stage in front of them isn't.
    const again = lines("Name,Address", ...["Ann", "Bob", "Ann", "Bob"].map((n, i) => `${n},${i} Main Street`));
    expect(readTable(again)).toMatchObject({ titleColumn: "Name", columns: [{ name: "Address", type: "text" }] });
    expect(readTable(lines("Status,Task", "Done,Write", "Done,Read", "Open,Rest", "Open,Run"))).toMatchObject({ titleColumn: "Task", columns: [{ name: "Status", type: "select" }] });
  });

  it("takes columns with no rows", () => {
    expect(readTable("Company,Role,Applied")).toEqual({ titleColumn: "Company", columns: [{ name: "Role", type: "text" }, { name: "Applied", type: "text" }], rows: [] });
  });

  it("gives each column a property storage takes", () => {
    const id = `p_${"a".repeat(22)}`;
    expect(propertyOf(id, { name: "Stage", type: "select", options: ["A", "B"] }, (o) => `o_${o}`)).toMatchObject({ id, type: "select", options: [{ id: "o_A", name: "A" }, { id: "o_B", name: "B" }] });
    expect(propertyOf(id, { name: "Share", type: "number", format: "percent" }, String)).toMatchObject({ type: "number", format: "percent" });
    expect(propertyOf(id, { name: "N", type: "number" }, String)).toMatchObject({ format: "plain" });
  });
});

describe("negative", () => {
  it("refuses what isn't text, nothing at all, and characters that can't be kept", () => {
    for (const odd of [undefined, null, 5, ["Name"], { csv: "Name" }]) expect(refusal(odd)).toBe("the table is CSV, as a string");
    for (const blank of ["", " \n\n ", "```csv\n\n```"]) expect(refusal(blank)).toMatch(/^the table is empty/);
    for (const bad of ["Name,N\nA\0,1", "Name,N\n\uD800,1"]) expect(refusal(bad)).toMatch(/can't be kept/);
  });

  it("refuses a quote that isn't closed, saying which row, wherever it is", () => {
    // In the last column it would hide every row after it in one cell.
    expect(refusal(lines("Name,City", "Ann,Oslo", 'Bob,"Bergen', "Cy,Oslo"))).toMatch(/quoted value in row 2 after the column names is never closed/);
    expect(refusal(lines("Name,City", '"Ann,Oslo', "Bob,Bergen"))).toMatch(/row 1 after the column names is never closed/);
    expect(refusal('"Name,City\nAnn,Oslo')).toMatch(/the first line, of column names, is never closed/);
  });

  it("refuses text after a closing quote", () => {
    expect(refusal(lines("Name,Size", 'Ann,"12" wide'))).toMatch(/^row 1 after the column names has text after a closing quote/);
  });

  it("refuses rows of another length, and blank ones between, saying which", () => {
    expect(refusal(lines("Name,Address", "Ann,1 High St", "Bob,12 Main St, Springfield"))).toMatch(/^row 2 after the column names has 3 values, and there are 2 columns/);
    expect(refusal(lines("Name,Address", "Ann"))).toMatch(/^row 1 after the column names has 1 values/);
    expect(refusal(lines("Name,Address", "Ann,1 High St", "", "Bob,2 High St"))).toBe("row 2 after the column names is blank: leave out blank lines");
  });

  it("refuses a line that stands for rows left out, however it is written", () => {
    for (const line of ["...", "… and so on", "... (97 more rows)", "(97 more rows)", "and 97 more rows", '"...",""', "...,"]) expect(refusal(lines("Name,City", "Ann,Oslo", line)), line).toMatch(/^row 2 after the column names stands for rows that weren't written: write every row out/);
    expect(refusal(lines("Fruit", "Fig", "..."))).toMatch(/stands for rows/);
    // With values beside it, or as a value, it is the person's own.
    expect(readTable(lines("Name,City", "...,Oslo", "Bob,...")).rows).toEqual([{ title: "...", values: ["Oslo"] }, { title: "Bob", values: ["..."] }]);
  });

  it("refuses other separators", () => {
    for (const d of [";", "\t", "|"]) expect(refusal(lines(`Name${d}City`, `Ann${d}Oslo`)), d).toMatch(/put commas between/);
  });

  it("refuses a column's name that would be cut", () => {
    const max = 256;
    expect(readTable(`Name,${"c".repeat(max)}`).columns[0]!.name).toHaveLength(max);
    expect(refusal(`Name,${"c".repeat(max + 1)}`)).toBe(`a column's name has ${max + 1} characters: at most ${max}`);
  });

  it("refuses a value too long for a cell, and a name too long for a title", () => {
    expect(refusal(lines("Name,Note", `Ann,${"x".repeat(10_001)}`))).toMatch(/^row 1 after the column names has a value of 10001 characters under "Note"/);
    expect(refusal(lines("Name,Note", "Ann,x", `${"x".repeat(1_001)},y`))).toMatch(/^row 2 after the column names has a name of 1001 characters under "Name"/);
  });
});

describe("edge cases", () => {
  it("takes the most rows, columns and characters, and refuses one more, never cutting", () => {
    expect(readTable(rowsOf(MAX_TABLE_ROWS)).rows).toHaveLength(MAX_TABLE_ROWS);
    expect(readTable(rowsOf(MAX_TABLE_ROWS - 1)).rows).toHaveLength(MAX_TABLE_ROWS - 1);
    expect(refusal(rowsOf(MAX_TABLE_ROWS + 1))).toBe(`the table has ${MAX_TABLE_ROWS + 1} rows: at most ${MAX_TABLE_ROWS} at once`);
    const wide = (n: number) => lines(Array.from({ length: n }, (_, i) => `C${i}`).join(","), Array.from({ length: n }, () => "x").join(","));
    expect(readTable(wide(MAX_TABLE_COLUMNS)).columns).toHaveLength(MAX_TABLE_COLUMNS - 1);
    expect(refusal(wide(MAX_TABLE_COLUMNS + 1))).toBe(`the table has ${MAX_TABLE_COLUMNS + 1} columns: at most ${MAX_TABLE_COLUMNS}`);
    const long = (n: number) => { const csv = lines("Name,Note", ...Array.from({ length: 10 }, (_, i) => `N${i},${"x".repeat(9_900)}`)); return csv + " ".repeat(n - csv.length); };
    expect(readTable(long(MAX_CSV)).rows).toHaveLength(10);
    expect(refusal(long(MAX_CSV + 1))).toMatch(/too long/);
    expect(refusal(",".repeat(MAX_CSV))).toMatch(/at most 200 rows and 20 columns|at most 20$/);
  });

  it("takes a cell and a title at their greatest length", () => {
    const table = readTable(lines("Name,Note", `${"n".repeat(1_000)},${"x".repeat(10_000)}`));
    expect([table.rows[0]!.title.length, (table.rows[0]!.values[0] as string).length]).toEqual([1_000, 10_000]);
  });

  it("numbers blank and repeated names, and cleans ones that can't be kept", () => {
    expect(readTable(lines("Name,,City,city,Column 2,Zero\u202Ewidth", "a,b,c,d,e,f")).columns.map((c) => c.name)).toEqual(["Column 2", "City", "city (2)", "Column 2 (2)", "Zerowidth"]);
  });

  it("keeps as text what looks like a date or a number and isn't one to storage", () => {
    const table = readTable(lines("Name,At,Code,Price,Year", "A,2026-01-05 10:00,00123,$50,2026-02-30", "B,2026-01-06,00124,\"1,200\",2026-01-01"));
    expect(table.columns.map((c) => c.type)).toEqual(["text", "text", "text", "text"]);
    expect(table.rows[0]!.values).toEqual(["2026-01-05 10:00", "00123", "$50", "2026-02-30"]);
  });

  it("a stage column stays text with more than seven values, or a long one, and is a select at the limits", () => {
    const stages = (n: number) => lines("Task,Status", ...Array.from({ length: n }, (_, i) => `T${i},S${i}`));
    expect([types(stages(7)), types(stages(8))]).toEqual([["select"], ["text"]]);
    expect([types(lines("Task,Status", `A,${"s".repeat(50)}`)), types(lines("Task,Status", `A,${"s".repeat(51)}`))]).toEqual([["select"], ["text"]]);
    expect(types(lines("Task,Status", "A,", "B,"))).toEqual(["text"]);
    // What the reader finds first stands: a priority of numbers is a number.
    expect(types(lines("Task,Priority", "A,1", "B,2"))).toEqual(["number"]);
  });

  it("keeps commas, quotes and line breaks inside values, and makes a title of several lines one", () => {
    const table = readTable('Name,Note\n"Ann\nLee","one, two\nthree ""four"""\nBob, x \n');
    expect(table.rows).toEqual([{ title: "Ann Lee", values: ['one, two\nthree "four"'] }, { title: "Bob", values: ["x"] }]);
    // Two characters that say a line break, inside a table whose lines are real, are the value's own.
    expect(readTable("Path,N\nC:\\new,1").rows[0]!.title).toBe("C:\\new");
  });

  it("reads a list of one column, blank values, and a table whose first column is all there is to name rows", () => {
    expect(readTable("Fruit\nApple\nPear")).toEqual({ titleColumn: "Fruit", columns: [], rows: [{ title: "Apple", values: [] }, { title: "Pear", values: [] }] });
    expect(readTable("Name,City\n,Oslo\nBob,").rows).toEqual([{ title: "", values: ["Oslo"] }, { title: "Bob", values: [null] }]);
    expect(readTable("Year,Total\n2025,10\n2026,20")).toMatchObject({ titleColumn: "Year", rows: [{ title: "2025", values: [10] }, { title: "2026", values: [20] }] });
  });

  it("reads other scripts, emoji and what looks like a formula as they are", () => {
    expect(readTable("名前,都市\n山田,東京 🗼\n=1+1,@home").rows).toEqual([{ title: "山田", values: ["東京 🗼"] }, { title: "=1+1", values: ["@home"] }]);
  });

  it("gives a percentage by its digits, without a rounding error", () => {
    expect(readTable("Name,Share\nA,7%\nB,28.7%\nC,-0.1%\nD,0%").rows.map((r) => r.values[0])).toEqual([0.07, 0.287, -0.001, 0]);
  });

  it("reads back any table written as CSV with every value quoted: no row or value lost, moved or cut", () => {
    const value = fc.string({ unit: "grapheme", maxLength: 12 }).map((s) => s.replaceAll("\0", ""));
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 5 }).chain((w) => fc.array(fc.array(value, { minLength: w, maxLength: w }), { minLength: 1, maxLength: 8 })), fc.constantFrom(",", ", ", " ,"), (rows, sep) => {
        const quoted = (row: string[]) => row.map((v) => `"${v.replaceAll('"', '""')}"`).join(sep);
        // Letters before each value keep every column text, so what comes back is what went in.
        const marked = rows.map((row, r) => row.map((v) => `x${r} ${v}`));
        const table = readTable([quoted(rows[0]!.map((_, i) => `Col${i}`)), ...marked.map(quoted)].join("\n"));
        expect(table.rows.map((r) => r.values)).toEqual(marked.map((row) => row.slice(1).map((v) => v.trim())));
      }),
      { numRuns: 300 },
    );
  });

  it("never fails in another way, whatever it is given, and reads damaged text of the greatest length quickly", () => {
    fc.assert(fc.property(fc.string({ unit: fc.constantFrom('"', ",", "\n", "\r", " ", "a", "1", "`", "\\", "n", "\t"), maxLength: 60 }), (csv) => {
      try {
        const t = readTable(csv);
        expect(t.rows.every((r) => r.values.length === t.columns.length)).toBe(true);
      } catch (error) {
        expect(error).toBeInstanceOf(TableProblem);
      }
    }), { numRuns: 2_000 });
    const start = performance.now();
    for (const unit of ['"', ' "', '",', "a ", "\n", "``` ", " \n"]) try { readTable(`Name,${unit.repeat(Math.floor(99_000 / unit.length))}`); } catch (error) { expect(error).toBeInstanceOf(TableProblem); }
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
