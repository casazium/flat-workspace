import { describe, expect, it } from "vitest";
import { inferColumn } from "./readers/infer.ts";
import { NULL_TOKEN, READING_KEYS, readCell, readingsFor, readingType, type ReadingKey } from "./readers/readings.ts";

/** Readings a member can choose for a column the readers kept as text (M4 PR 3). */

const value = (key: ReadingKey, cell: string) => {
  const read = readCell(key, cell);
  return read.ok ? read.value : "no fit";
};

describe("positive", () => {
  it("reads numbers with thousands separators and a dot for decimals", () => {
    expect(value("number", "1,234,567.89")).toBe(1234567.89);
    expect(value("number", "1 234.5")).toBe(1234.5);
    expect(value("number", "1'234")).toBe(1234);
    expect(value("number", "12")).toBe(12);
    expect(value("number", "0.5")).toBe(0.5);
    expect(value("number", "1.234")).toBe(1.234);
  });

  it("reads numbers with a comma for decimals and dots, spaces or apostrophes between thousands", () => {
    expect(value("number-comma", "1.234.567,89")).toBe(1234567.89);
    expect(value("number-comma", "1 234,5")).toBe(1234.5);
    expect(value("number-comma", "1 234,5")).toBe(1234.5);
    expect(value("number-comma", "1.234")).toBe(1234);
    expect(value("number-comma", "3,5")).toBe(3.5);
  });

  it("reads amounts with a currency sign before or after, and a minus either side of a leading sign", () => {
    expect(value("number", "$1,200.00")).toBe(1200);
    expect(value("number", "$ 5")).toBe(5);
    expect(value("number", "-$5")).toBe(-5);
    expect(value("number", "$-5")).toBe(-5);
    expect(value("number-comma", "12,50 €")).toBe(12.5);
    expect(value("number-comma", "-1.000 €")).toBe(-1000);
    expect(value("number", "£3")).toBe(3);
    expect(value("number", "¥1,000")).toBe(1000);
  });

  it("reads dates day first, month first and year first, with slashes, dots or dashes", () => {
    expect(value("date-dmy", "25/12/2024")).toBe("2024-12-25");
    expect(value("date-dmy", "1.2.2024")).toBe("2024-02-01");
    expect(value("date-mdy", "12/25/2024")).toBe("2024-12-25");
    expect(value("date-mdy", "1-2-2024")).toBe("2024-01-02");
    expect(value("date-ymd", "2024/12/25")).toBe("2024-12-25");
    expect(value("date-ymd", "2024.1.5")).toBe("2024-01-05");
  });

  it("leaves empty cells and null tokens empty under every reading but text, which keeps them as written", () => {
    for (const key of READING_KEYS.filter((k) => k !== "text")) for (const cell of ["", "  ", "n/a", "NA", "null", "None", "-"]) expect(value(key, cell)).toBeNull();
    expect(value("text", "n/a")).toBe("n/a");
    expect(value("text", "  hello ")).toBe("hello");
    expect(value("text", "")).toBeNull();
  });

  it("lists the readings that fit every cell of a column", () => {
    expect(readingsFor(["1,234.50", "12", "n/a", ""])).toEqual(["number"]);
    expect(readingsFor(["1.234,50", "12"])).toEqual(["number-comma"]);
    expect(readingsFor(["1.234", "2.500"])).toEqual(["number", "number-comma"]);
    expect(readingsFor(["25/12/2024", "13/01/2024"])).toEqual(["date-dmy"]);
    expect(readingsFor(["12/25/2024", "01/13/2024"])).toEqual(["date-mdy"]);
    expect(readingsFor(["01/02/2024", "03/04/2024"])).toEqual(["date-dmy", "date-mdy"]);
    expect(readingsFor(["2024/01/02"])).toEqual(["date-ymd"]);
  });

  it("names the type each reading writes", () => {
    expect(READING_KEYS.map(readingType)).toEqual(["text", "number", "number", "date", "date", "date"]);
  });

  it("offers a reading for every kind of value the readers keep as text with a resemblance", () => {
    for (const column of [["1,234", "5"], ["$5", "€6"], ["25/12/2024", "1/1/2024"], ["1.234,5", "2"]]) {
      const inferred = inferColumn("x", column);
      expect(inferred.type).toBe("text");
      expect(inferred.candidates.length).toBeGreaterThan(0);
      expect(readingsFor(column).length).toBeGreaterThan(0);
    }
  });
});

describe("negative", () => {
  it("doesn't read separators used unevenly, or in the other reading's places", () => {
    for (const cell of ["1,23,456", "12,34.5", "1,234,56", "1.234.5", "1,,234", "1, 234", ",5", "1,", "1."]) expect(value("number", cell), cell).toBe("no fit");
    expect(value("number", "1.234,5")).toBe("no fit");
    expect(value("number-comma", "1,234.5")).toBe("no fit");
  });

  it("doesn't read codes, words, two signs or two currencies", () => {
    for (const cell of ["007", "0012.5", "abc", "12abc", "$5$", "$€5", "--5", "-$-5", "5-", "5$-", "+5", "1e5", "0x10", "Infinity", "(5)"]) expect(value("number", cell), cell).toBe("no fit");
  });

  it("doesn't read more than 15 significant digits, which a number can't hold", () => {
    expect(value("number", "1234567890123456")).toBe("no fit");
    expect(value("number", "123456789012345")).toBe(123456789012345);
  });

  it("doesn't read dates that don't exist, or that don't match the order", () => {
    for (const cell of ["31/02/2024", "29/02/2023", "00/01/2024", "01/13/2024", "1/1/24/1", "2024-01-01T10:00", "01/01/124", "1/1"]) expect(value("date-dmy", cell), cell).toBe("no fit");
    expect(value("date-mdy", "25/12/2024")).toBe("no fit");
    expect(value("date-ymd", "25/12/2024")).toBe("no fit");
    expect(value("date-dmy", "2024/12/25")).toBe("no fit");
    expect(value("date-dmy", "01/02.2024")).toBe("no fit");
    expect(value("date-ymd", "2024/12/250")).toBe("no fit");
  });

  it("offers no reading for a column one cell of which doesn't fit, or with nothing to read", () => {
    expect(readingsFor(["1,234", "lots"])).toEqual([]);
    expect(readingsFor(["", "n/a", "-"])).toEqual([]);
    expect(readingsFor([])).toEqual([]);
  });
});

describe("edge cases", () => {
  it("reads two-digit years as the nearest century people mean", () => {
    expect(value("date-dmy", "1/2/24")).toBe("2024-02-01");
    expect(value("date-mdy", "1/2/69")).toBe("2069-01-02");
    expect(value("date-mdy", "1/2/70")).toBe("1970-01-02");
    expect(value("date-dmy", "1/2/124")).toBe("no fit");
    expect(value("date-ymd", "24/1/2")).toBe("no fit");
  });

  it("knows leap years, including centuries", () => {
    expect(value("date-ymd", "2024/2/29")).toBe("2024-02-29");
    expect(value("date-ymd", "2000/2/29")).toBe("2000-02-29");
    expect(value("date-ymd", "1900/2/29")).toBe("no fit");
    expect(value("date-ymd", "0000/1/1")).toBe("no fit");
    expect(value("date-ymd", "0001/1/1")).toBe("0001-01-01");
  });

  it("reads zero without a sign, and a lone zero, but not a minus alone", () => {
    expect(Object.is(value("number", "-0"), 0)).toBe(true);
    expect(value("number", "0")).toBe(0);
    expect(value("number", "-$0.00")).toBe(0);
    expect(value("number", "-")).toBeNull();
  });

  it("trims spaces and no-break spaces around a cell", () => {
    expect(value("number", "  $ 1,000  ")).toBe(1000);
    expect(value("number-comma", " 5,5 €")).toBe(5.5);
    expect(value("date-dmy", " 1/1/2024 ")).toBe("2024-01-01");
  });

  it("matches null tokens whole, case aside", () => {
    expect(NULL_TOKEN.test("N/A")).toBe(true);
    expect(NULL_TOKEN.test("n/a/b")).toBe(false);
    expect(NULL_TOKEN.test("nothing")).toBe(false);
  });

  it("reads one long column the same as its cells one by one", () => {
    const cells = Array.from({ length: 10_000 }, (_, i) => `$${(i * 1000).toLocaleString("en-US")}.50`);
    expect(readingsFor(cells)).toEqual(["number"]);
    expect(value("number", cells.at(-1)!)).toBe(9_999_000.5);
  });

  it("reads a one-cell column", () => {
    expect(readingsFor(["€5"])).toEqual(["number", "number-comma"]);
  });
});
