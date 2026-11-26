import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { demo } from "./demo.ts";

const golden = readFileSync(new URL("../../fixtures/demo-output.txt", import.meta.url), "utf8");
const source = readFileSync(new URL("./demo.ts", import.meta.url), "utf8");

/** Every module specifier a source names: static imports and exports, dynamic imports and requires. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) found.push(match[1]!);
  for (const match of text.matchAll(/\brequire\s*\(\s*["']([^"']+)["']/g)) found.push(match[1]!);
  return found;
}

const row = (lines: string[], first: string) => lines.find((line) => line.trimStart().startsWith(first)) ?? "";

describe("positive", () => {
  it("prints exactly the committed golden output", () => {
    expect(`${demo().join("\n")}\n`).toBe(golden);
  });

  it("shows each state where it belongs, for a member and for a row-only guest", () => {
    const lines = demo();
    const expected: [string, string][] = [
      ["Cycle A", "#REF! (cycle)"],
      ["Disabled", "#N/A (disabled)"],
      ["Not synced", "calculating"],
      ["Newer", "updateRequired"],
      ["Too costly", "#NUM! (fuel)"],
      ["Broken", "#NAME?"],
    ];
    for (const [name, member] of expected) {
      const line = row(lines, name);
      expect(line).toContain(member);
      expect(line.trimEnd().endsWith("notAvailable")).toBe(true);
    }
  });

  it("shows the incremental pass equal to a full recompute, the rollup before and after, and the caught Error", () => {
    const text = demo().join("\n");
    expect(text).toContain("The incremental pass equals a full recompute: yes.");
    expect(text).toContain("rollup summing Remaining over its tasks): 17");
    expect(text).toContain("Hours left is now 11.");
    expect(text).toContain('its Pace is #DIV/0!, and Safe pace catches it with IFERROR: "due today"');
  });

  it("shows a view over a column in a state as that state as a whole, never as a partial set of rows", () => {
    const lines = demo();
    const step = lines.slice(lines.findIndex((line) => line.startsWith("5.")), lines.findIndex((line) => line.startsWith("6.")));
    expect(step.filter((line) => line.includes("The whole view shows"))).toEqual(["  The whole view shows: calculating.", "  The whole view shows: notAvailable."]);
    expect(step.join("\n")).not.toContain("Filter Remaining > 0 keeps");
  });
});

describe("negative", () => {
  it("imports nothing but the package entry point", () => {
    expect(specifiers(source)).toEqual(["../index.ts"]);
  });

  it("would notice an import that reaches past the entry point, static or dynamic", () => {
    expect(specifiers('import { evaluate } from "../eval/evaluate.ts";')).toEqual(["../eval/evaluate.ts"]);
    expect(specifiers('const m = await import("../eval/fuel.ts");')).toEqual(["../eval/fuel.ts"]);
    expect(specifiers('export { x } from "../eval/value.ts";')).toEqual(["../eval/value.ts"]);
    expect(specifiers('const m = require("node:fs");')).toEqual(["node:fs"]);
  });

  it("shows a broken formula as #NAME? instead of crashing the pass", () => {
    expect(() => demo()).not.toThrow();
    expect(row(demo(), "Broken")).toContain("#NAME?");
  });
});

describe("edge cases", () => {
  it("gives the same lines when run twice in one process", () => {
    expect(demo()).toEqual(demo());
  });

  it("stops the costly cell just past the cell budget, not long after it", () => {
    const line = row(demo(), "The costly cell stopped after");
    const spent = Number(/after ([\d,]+) units/.exec(line)![1]!.replaceAll(",", ""));
    expect(spent).toBeGreaterThan(216_609);
    expect(spent).toBeLessThan(216_609 * 1.05);
  });

  it("shows a decomposed name composed, and leaves no trailing spaces", () => {
    const lines = demo();
    expect(row(lines, "pick photos")).toContain("Börje");
    expect(lines.join("\n")).not.toContain("ö");
    for (const line of lines) expect(line).toBe(line.trimEnd());
  });
});
