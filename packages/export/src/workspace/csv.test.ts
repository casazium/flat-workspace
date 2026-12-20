import { describe, expect, it } from "vitest";
import { encodeCsv, guard, quote } from "./csv.ts";

/** A database's CSV (docs/design/workspace-export.md, "Databases"): RFC 4180, opened safely by spreadsheets. */

describe("positive", () => {
  it("writes a header and rows, UTF-8 with a byte-order mark and CRLF line ends", () => {
    expect(encodeCsv([["id", "Name"], ["r1", "Fix"]])).toBe("\uFEFFid,Name\r\nr1,Fix\r\n");
  });

  it("writes numbers as they are, negative ones included", () => {
    for (const n of ["-5", "-0.25", "-.5", "1e-3", "-2E+10", "+"]) expect(guard(n)).toBe(n === "+" ? "'+" : n);
  });
});

describe("negative", () => {
  it("stops a spreadsheet running a text field as a formula", () => {
    for (const risky of ["=SUM(A1)", "+1+1", "-cmd", "@SUM(A1)", "\tx", "\rx", "=1"]) expect(guard(risky)).toBe(`'${risky}`);
    expect(encodeCsv([["=HYPERLINK(\"x\")"]])).toBe('\uFEFF"\'=HYPERLINK(""x"")"\r\n');
  });
});

describe("edge cases", () => {
  it("quotes a field with a comma, quote, line break or space at an edge, doubling quotes", () => {
    expect(quote("a,b")).toBe('"a,b"');
    expect(quote('say "hi"')).toBe('"say ""hi"""');
    expect(quote("one\ntwo")).toBe('"one\ntwo"');
    expect(quote(" lead")).toBe('" lead"');
    expect(quote("trail ")).toBe('"trail "');
    expect(quote("plain")).toBe("plain");
    expect(quote("")).toBe("");
  });

  it("writes an empty table as just the mark, and Unicode as it is", () => {
    expect(encodeCsv([])).toBe("\uFEFF\r\n");
    expect(encodeCsv([["Réunion 🚀"]])).toBe("\uFEFFRéunion 🚀\r\n");
  });
});
