import { Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { LIMITS } from "./limits.ts";
import { detectDelimiter, readCsv, scanCsv } from "./readers/csv.ts";
import { inferColumn, isIsoDate, parseNumber, parsePercent } from "./readers/infer.ts";
import { ReaderLimit } from "./types.ts";

const rows = (text: string, d = ",") => scanCsv(text, d).rows;
const typeOf = (cells: string[], header = "col") => inferColumn(header, cells);

describe("CSV", () => {
  describe("positive", () => {
    it("scans RFC 4180 quoting, embedded delimiters, newlines and escaped quotes", () => {
      expect(rows('a,b\n"x,y","l1\nl2"\n"say ""hi""",z\n')).toEqual([["a", "b"], ["x,y", "l1\nl2"], ['say "hi"', "z"]]);
    });

    it("treats every line ending as a row end, including mixed ones", () => {
      expect(rows("a,b\r\n1,2\n3,4\r5,6")).toEqual([["a", "b"], ["1", "2"], ["3", "4"], ["5", "6"]]);
    });

    it.each([[",", "a,b\n1,2\n"], [";", "a;b\n1;2\n"], ["\t", "a\tb\n1\t2\n"], ["|", "a|b\n1|2\n"]])("detects %j", (delimiter, text) => {
      expect(detectDelimiter(text)).toMatchObject({ delimiter, sure: true, oneColumn: false });
    });

    it("reads a database with typed values and untouched raw cells", () => {
      const db = readCsv("name, qty ,when,ok\nA, 5.50 ,2026-01-02,true\nB,3,2026-01-03,false\n", "d.csv");
      expect(db.name).toBe("d");
      expect(db.columns.map((c) => c.property.type)).toEqual(["text", "number", "date", "checkbox"]);
      expect(db.columns[1]!.property.name).toBe("qty");
      expect(db.rows[0]!.raw).toEqual(["A", " 5.50 ", "2026-01-02", "true"]);
      expect(db.rows[0]!.values).toEqual(["A", 5.5, "2026-01-02", true]);
      for (const c of db.columns) expect(() => Property.parse(c.property)).not.toThrow();
    });

    it("stores select values as option ids", () => {
      const db = readCsv("s\nopen\nshut\nopen\nshut\n", "d.csv");
      const p = db.columns[0]!.property;
      if (p.type !== "select") throw new Error("expected select");
      expect(p.options.map((o) => o.name)).toEqual(["open", "shut"]);
      expect(db.rows[0]!.values[0]).toBe(p.options[0]!.id);
    });

    it.each([["5", 5], ["-3", -3], ["0", 0], ["0.5", 0.5], ["5.50", 5.5], ["123456789012345", 123456789012345], ["0.000000001", 1e-9]])("parses the number %s", (cell, value) => {
      expect(parseNumber(cell)).toBe(value);
    });

    it.each(["2026-01-02", "2024-02-29", "2000-02-29", "2026-12-31T23:59:59Z", "2026-01-02T03:04", "2026-01-02 03:04:05.123+02:00", "2026-01-02T03:04:05-14:00"])("accepts the date %s", (cell) => {
      expect(isIsoDate(cell)).toBe(true);
    });
  });

  describe("negative", () => {
    it.each(["", "01", "007", "+5", "1E5", "1e5", "NaN", "Infinity", "-0", "-0.0", "1.2.3", "1,5", " 1", ".5", "5.", "--1", "1234567890123456", "12345678901234.56", "9".repeat(50)])("refuses the number %j", (cell) => {
      expect(parseNumber(cell)).toBeNull();
    });

    it.each(["2026-02-30", "2026-13-01", "2026-00-10", "2026-01-00", "2100-02-29", "1900-02-29", "2026-1-2", "26-01-02", "2026-01-02T24:00", "2026-01-02T23:60", "2026-01-02T23:59:60", "2026-01-02T03:04+15:00", "2026-01-02T03:04+02:60", "01/02/2026"])("refuses the date %s", (cell) => {
      expect(isIsoDate(cell)).toBe(false);
    });

    it("doesn't let malformed quoting swallow later rows", () => {
      const s = scanCsv('"x"y,2\na,b\n', ",");
      expect(s.rows).toEqual([["xy", "2"], ["a", "b"]]);
      expect(s.raw[0]).toEqual(['"x"y', "2"]);
      expect(s.issues).toEqual([{ kind: "text-after-quote", row: 0 }]);
    });

    it("reports an unterminated quote and keeps its text", () => {
      const s = scanCsv('a,b\n1,"open\nmore', ",");
      expect(s.rows[1]).toEqual(["1", "open\nmore"]);
      expect(s.issues).toEqual([{ kind: "unterminated-quote", row: 1 }]);
      const db = readCsv('a,b\n1,"open\nmore', "d.csv");
      expect(db.columns).toHaveLength(2);
      expect(db.report.some((i) => i.construct === "csv-quote")).toBe(true);
    });

    it("keeps formula-like text as text and flags it", () => {
      const db = readCsv("c\n=SUM(A1)\n@x\n+cmd\n-cmd\n", "d.csv");
      expect(db.columns[0]!.property.type).toBe("text");
      expect(db.rows[0]!.values[0]).toBe("=SUM(A1)");
      expect(db.report.find((i) => i.construct === "formula-text")!.reason).toContain("4 cells");
    });

    it.each([
      ["a mixed column", ["5", "x"], "text"],
      ["one N/A among numbers", ["5", "N/A"], "text"],
      ["a mix of numbers and percents", ["5", "5%"], "text"],
      ["a single-value yes", ["yes", "yes"], "text"],
      ["a country code NO", ["NO", "NO"], "text"],
      ["mixed-case booleans", ["True", "false"], "text"],
      ["an unsafe URL", ["https://e.com", "javascript:alert(1)"], "text"],
      ["a URL with credentials", ["https://u:p@e.com", "https://e.com"], "text"],
      ["a bad calendar date", ["2026-02-30", "2026-01-01"], "text"],
      ["1 and 0 without a boolean name", ["1", "0"], "number"],
    ])("doesn't over-type %s", (_n, cells, type) => {
      expect(typeOf(cells).type).toBe(type);
    });

    it("enforces row, column and cell limits", () => {
      expect(() => scanCsv("x\n".repeat(LIMITS.csvRows + 1), ",")).toThrow(ReaderLimit);
      expect(() => scanCsv(`${",".repeat(LIMITS.csvColumns)}\n`, ",")).toThrow(ReaderLimit);
      const wide = `${"a,".repeat(999)}a\n`;
      expect(() => scanCsv(wide.repeat(2_001), ",")).toThrow(/cells/);
      // Wide rows first, so the delimiter is clear; padding the short rows after them would exceed the budget.
      const wideRow = `${"h,".repeat(999)}h\n`;
      expect(() => readCsv(`${wideRow.repeat(100)}${"x\n".repeat(LIMITS.csvRows - 200)}`, "d.csv")).toThrow(/cells after padding/);
    });
  });

  describe("edge cases", () => {
    it("handles empty input, a header only, one cell, and no trailing newline", () => {
      expect(rows("")).toEqual([]);
      expect(rows("a")).toEqual([["a"]]);
      expect(rows("a,b")).toEqual([["a", "b"]]);
      expect(readCsv("", "d.csv")).toMatchObject({ columns: [], rows: [] });
      expect(readCsv("a,b\n", "d.csv").columns).toHaveLength(2);
    });

    it("a trailing newline adds no row; a real blank line does, and is reported", () => {
      expect(rows("a\n")).toEqual([["a"]]);
      expect(rows("a\n\nb\n")).toEqual([["a"], [""], ["b"]]);
      expect(rows("a\r\n\r\nb")).toEqual([["a"], [""], ["b"]]);
      const db = readCsv("a,b\n1,2\n\n3,4\n", "d.csv");
      expect(db.rows).toHaveLength(3);
      expect(db.report.find((i) => i.reason === "blank line kept as an empty row")).toBeDefined();
    });

    it("keeps trailing empty fields", () => {
      expect(rows("a,\n,\n")).toEqual([["a", ""], ["", ""]]);
      expect(rows("a,b,")).toEqual([["a", "b", ""]]);
      expect(rows("a,\r\nb,c")).toEqual([["a", ""], ["b", "c"]]);
    });

    it("stops at maxRows in every row-ending path", () => {
      expect(scanCsv("a\nb\nc\n", ",", 1)).toMatchObject({ rows: [["a"]], truncated: true });
      expect(scanCsv("a,\nb,\n", ",", 1)).toMatchObject({ rows: [["a", ""]], truncated: true });
      expect(scanCsv("a\n\n\nb\n", ",", 2)).toMatchObject({ rows: [["a"], [""]], truncated: true });
    });

    it("falls back to one column for prose with commas, and prefers semicolons over decimal commas", () => {
      expect(detectDelimiter("name\nSmith, John\nJones, Amy\n")).toMatchObject({ oneColumn: true });
      expect(detectDelimiter("1,5;2,5\n3,5;4,5\n").delimiter).toBe(";");
      expect(detectDelimiter('id;note\n1;"a, b\nc, d"\n2;"e, f"\n').delimiter).toBe(";");
      expect(detectDelimiter("a, b\nfoo\nbar\n").oneColumn).toBe(true);
      expect(detectDelimiter("").oneColumn).toBe(true);
      const db = readCsv('name\n"Smith, John"\nA,B\n', "d.csv");
      expect(db.columns).toHaveLength(1);
      expect(db.rows[1]!.raw).toEqual(["A,B"]);
    });

    it("tolerates one stray row, but not a header with nothing matching it", () => {
      expect(detectDelimiter("a,b\n1,2\n3\n")).toMatchObject({ delimiter: ",", oneColumn: false });
      expect(detectDelimiter("a,b\nonly\n").oneColumn).toBe(true);
    });

    it("reports when several delimiters fit equally", () => {
      const d = detectDelimiter("a,b;c\nd,e;f\n");
      expect(d.sure).toBe(false);
      expect(readCsv("a,b;c\nd,e;f\n", "d.csv").report.find((i) => i.construct === "delimiter")!.outcome).toBe("approximate");
    });

    it("pads short rows, extends long ones, and names blank or duplicate headers", () => {
      const long = readCsv("a,,a\n1,2,3,4\n5,6,7\n", "d.csv");
      expect(long.columns.map((c) => c.property.name)).toEqual(["a", "Column 2", "a (2)", "Column 4"]);
      expect(long.report.some((i) => i.reason === "row longer than the header")).toBe(true);
      const short = readCsv("a,b,c\n1,2,3\n5\n", "d.csv");
      expect(short.rows[1]!.raw).toEqual(["5", "", ""]);
      expect(short.rows[1]!.values[1]).toBeNull();
      expect(short.report.some((i) => i.reason === "short row padded with empty cells")).toBe(true);
    });

    it("suffixes around existing names", () => {
      const db = readCsv("x,x (2),x\n1,2,3\n", "d.csv");
      expect(db.columns.map((c) => c.property.name)).toEqual(["x", "x (2)", "x (3)"]);
    });

    it("treats whitespace-only cells as empty and replaces NUL", () => {
      const db = readCsv("a,b\n   ,x\0y\n1,z\n", "d.csv");
      expect(db.rows[0]!.values[0]).toBeNull();
      expect(db.rows[0]!.raw[0]).toBe("   ");
      expect(db.rows[0]!.values[1]).toBe("x\uFFFDy");
      expect(db.columns[0]!.property.type).toBe("number");
    });

    it("flags number shapes that may be something else", () => {
      for (const cells of [["1.234", "2.500"], ["1.1", "1.2"], ["94107", "10001"], ["5551234567", "5557654321"]]) {
        expect(typeOf(cells)).toMatchObject({ type: "number", confidence: "needs-confirmation", candidates: expect.arrayContaining(["text"]) });
      }
      for (const cells of [["5.50", "3.25"], ["1", "22", "333"], ["12345", "123"], ["10.5", "200.25"], ["1.5", "2.25", "3.125", "4.99"], ["0.125", "0.25", "0.5"], ["12.345", "7.1", "3.14159"], ["1.10", "1.9"]]) {
        expect(typeOf(cells)).toMatchObject({ type: "number", confidence: "certain" });
      }
    });

    it("reads percentages, booleans by case, and 1/0 only under a boolean name", () => {
      expect(typeOf(["5%", "12.5%"])).toMatchObject({ type: "number", format: "percent" });
      expect(typeOf(["5%", "12.5%"]).convert("12.5%")).toBe(0.125);
      expect(typeOf(["TRUE", "FALSE"])).toMatchObject({ type: "checkbox", confidence: "certain" });
      expect(typeOf(["Yes", "No"])).toMatchObject({ type: "checkbox", confidence: "needs-confirmation" });
      expect(typeOf(["Yes", "No"]).convert("No")).toBe(false);
      expect(typeOf(["y", "n"]).type).toBe("checkbox");
      expect(typeOf(["on", "off"]).type).toBe("checkbox");
      for (const header of ["is_active", "has-key", "Active", "enabled", "done", "completed"]) {
        const inferred = typeOf(["1", "0"], header);
        expect(inferred.type).toBe("checkbox");
        expect(inferred.convert("1")).toBe(true);
      }
      expect(typeOf(["1", "1"], "is_active").type).toBe("number");
    });

    it("applies the select thresholds at their boundaries", () => {
      expect(typeOf(["a", "b", "a", "b"]).type).toBe("select");
      expect(typeOf(["a", "b", "a"]).type).toBe("text");
      expect(typeOf(["a", "b", "c", "a", "b"]).type).toBe("text");
      const twenty = Array.from({ length: 40 }, (_, i) => `v${i % 20}`);
      const twentyOne = Array.from({ length: 42 }, (_, i) => `v${i % 21}`);
      expect(typeOf(twenty).type).toBe("select");
      expect(typeOf(twentyOne).type).toBe("text");
    });

    it("keeps resemblances as candidates on text columns", () => {
      expect(typeOf(["1,234.56", "2,000.00"])).toMatchObject({ type: "text", candidates: ["number"] });
      expect(typeOf(["$5.00", "$12"])).toMatchObject({ type: "text", candidates: ["number"] });
      expect(typeOf(["01/02/2026", "2026-01-03"])).toMatchObject({ type: "text", candidates: ["date"] });
      expect(typeOf(["5", "N/A"])).toMatchObject({ type: "text", candidates: ["number"] });
      expect(typeOf(["N/A", "none"])).toMatchObject({ type: "text", candidates: [] });
      expect(typeOf([""])).toMatchObject({ type: "text", candidates: [] });
    });

    it("lists other types that also fit", () => {
      expect(typeOf(["1", "2", "1", "2"])).toMatchObject({ type: "number", candidates: ["select"] });
      expect(typeOf(["true", "false", "true", "false"])).toMatchObject({ type: "checkbox", candidates: ["select"] });
    });

    it("scans adversarial quoting in linear time", () => {
      const quotes = '"'.repeat(2_000_000);
      const t = performance.now();
      scanCsv(quotes, ",");
      scanCsv(`${'"a'.repeat(500_000)}`, ",");
      // About 30 ms on a developer machine; a loaded shared CI runner has taken over 3 s. A quadratic scan of 2 million
      // quotes would take hours, so 10 s still tells linear from quadratic.
      expect(performance.now() - t).toBeLessThan(10_000);
    });
  });
});

describe("percentages, stored as a share of one", () => {
  it("positive: 45% is 0.45, by the digits as written, with the cell's own text kept", () => {
    const cells = [["45%", 0.45], ["7%", 0.07], ["28.7%", 0.287], ["0.1%", 0.001], ["100%", 1], ["250%", 2.5], ["-12.5%", -0.125], ["0%", 0], ["5.50%", 0.055]] as const;
    const db = readCsv(`Name,Share\n${cells.map(([c], i) => `r${i},${c}`).join("\n")}\ne,\n`, "d.csv");
    expect(db.columns[1]).toMatchObject({ confidence: "certain", property: { type: "number", format: "percent" } });
    expect(db.rows.map((r) => r.values[1])).toEqual([...cells.map(([, v]) => v), null]);
    expect(db.rows.map((r) => r.raw[1])).toEqual([...cells.map(([c]) => c), ""]);
  });

  it("negative: what isn't a plain percentage is none, and one such cell keeps the column as text", () => {
    for (const cell of ["45", "%", "45 %", "%45", "45%%", "1,234%", "+5%", "05%", "-0%", "1e2%", "n/a", "", "٤٥%"]) {
      expect(parsePercent(cell), cell).toBeNull();
      if (cell !== "") expect(typeOf(["5%", cell]).type, cell).toBe("text");
    }
    expect(typeOf(["5%", "5"]).convert("5%")).toBe("5%");
  });

  it("edge cases: every tenth of a percent, and the longest number read, is the nearest the digits allow", () => {
    for (let i = 1; i <= 2_000; i++) {
      const digits = `${Math.floor(i / 10)}.${i % 10}`;
      expect(parsePercent(`${digits}%`), digits).toBe(Number((i / 1000).toFixed(3)));
    }
    expect(parsePercent("123456789012.345%")).toBe(1234567890.12345);
    expect(parsePercent("1234567890123456%")).toBeNull();
  });
});
