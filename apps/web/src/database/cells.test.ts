import type { Property } from "@workspace/schema";
import { inferColumn, propertyFor } from "@workspace/import";
import { cellProblem, MAX_TEXT } from "@workspace/schema/cells";
import { describe, expect, it } from "vitest";
import { newProperty } from "../rows/databases.ts";
import { cellText, editText, fits, parseCell, TYPE_NAMES, type Person } from "./cells.ts";

/** How cells read and what typing into one means (M3 PR 3); a value parsed here is one the server's own check takes. */
const PEOPLE: Person[] = [
  { id: "u_ada", name: "Ada" },
  { id: "u_lin", name: "Lin Wei" },
  { id: "u_blank", name: "  " },
];
const options = [
  { id: "o_todo", name: "To do" },
  { id: "o_done", name: "Done" },
];
const P = {
  text: newProperty("p_text", "Notes", "text"),
  number: newProperty("p_number", "Cost", "number"),
  percent: { ...newProperty("p_pct", "Share", "number"), format: "percent" } as Property,
  currency: { ...newProperty("p_cur", "Price", "number"), format: "currency" } as Property,
  select: { ...newProperty("p_select", "Status", "select"), options } as Property,
  multi: { ...newProperty("p_multi", "Tags", "multiSelect"), options } as Property,
  date: newProperty("p_date", "Due", "date"),
  checkbox: newProperty("p_check", "Done?", "checkbox"),
  person: newProperty("p_person", "Owner", "person"),
  url: newProperty("p_url", "Link", "url"),
  formula: { id: "p_f", name: "Total", version: 0, deletedAt: null, type: "formula" } as Property,
};
const members = new Set(PEOPLE.map((p) => p.id));
const parsed = (p: Property, text: string) => parseCell(p, text, PEOPLE);
const value = (p: Property, text: string) => {
  const r = parsed(p, text);
  if (!r.ok) throw new Error(r.problem);
  return r.value;
};

describe("positive", () => {
  it("reads typed text as each type's value, and the server's check takes every one", () => {
    const cases: Array<[Property, string, unknown]> = [
      [P.text, "Call back", "Call back"],
      [P.number, "1,250.5", 1250.5],
      [P.number, "-3e2", -300],
      [P.percent, "45%", 0.45],
      [P.percent, "0.45", 0.45],
      [P.checkbox, "yes", true],
      [P.checkbox, "No", false],
      [P.date, "2026-12-10", "2026-12-10"],
      [P.url, "example.com/a", "https://example.com/a"],
      [P.url, "mailto:a@example.test", "mailto:a@example.test"],
      [P.person, "lin wei", "u_lin"],
      [P.select, "Done", "o_done"],
      [P.multi, "Done, To do", ["o_done", "o_todo"]],
    ];
    for (const [p, text, expected] of cases) {
      expect(value(p, text), `${p.type} ${text}`).toEqual(expected);
      expect(cellProblem(p, expected, members), `${p.type} ${text}`).toBeNull();
    }
  });

  it("shows each type's value as a person reads it, and edits it as they'd type it", () => {
    expect(cellText(P.number, 1250.5, PEOPLE)).toBe("1,250.5");
    expect(cellText(P.percent, 0.45, PEOPLE)).toBe("45%");
    expect(cellText(P.currency, 3, PEOPLE)).toBe("3.00");
    expect(cellText(P.checkbox, true, PEOPLE)).toBe("Yes");
    expect(cellText(P.date, "2026-12-10", PEOPLE)).toBe("Dec 10, 2026");
    expect(cellText(P.date, "2026-12-10T15:30:00Z", PEOPLE)).toMatch(/Dec 10, 2026/);
    expect(cellText(P.person, "u_ada", PEOPLE)).toBe("Ada");
    expect(cellText(P.select, "o_done", PEOPLE)).toBe("Done");
    expect(cellText(P.multi, ["o_todo", "o_done"], PEOPLE)).toBe("To do, Done");
    expect(cellText(P.url, "https://example.com", PEOPLE)).toBe("https://example.com");
    expect(editText(P.number, 1250.5, PEOPLE)).toBe("1250.5");
    expect(editText(P.date, "2026-12-10T15:30:00Z", PEOPLE)).toBe("2026-12-10");
    expect(editText(P.multi, ["o_todo", "o_done"], PEOPLE)).toBe("To do, Done");
    // What an editor starts with reads back as the same value.
    for (const [p, v] of [
      [P.number, 1250.5],
      [P.select, "o_done"],
      [P.multi, ["o_todo", "o_done"]],
      [P.person, "u_lin"],
      [P.date, "2026-01-31"],
      [P.checkbox, false],
    ] as Array<[Property, unknown]>) {
      expect(value(p, editText(p, v, PEOPLE)), p.type).toEqual(v);
    }
  });

  it("names new options a select doesn't have yet, standing for themselves until made", () => {
    expect(parsed(P.select, "Blocked")).toEqual({ ok: true, value: "Blocked", newOptions: ["Blocked"] });
    expect(parsed(P.multi, "Done, Blocked, Later")).toEqual({ ok: true, value: ["o_done", "Blocked", "Later"], newOptions: ["Blocked", "Later"] });
  });
});

describe("negative", () => {
  it("refuses what a type can't hold, saying what it wants", () => {
    expect(parsed(P.number, "twelve")).toEqual({ ok: false, problem: "Enter a number." });
    expect(parsed(P.number, "0x10")).toEqual({ ok: false, problem: "Enter a number." });
    expect(parsed(P.number, "1e400")).toEqual({ ok: false, problem: "Enter a number." });
    expect(parsed(P.number, "Infinity")).toEqual({ ok: false, problem: "Enter a number." });
    expect(parsed(P.checkbox, "maybe")).toEqual({ ok: false, problem: "Enter yes or no." });
    expect(parsed(P.date, "10/12/2026")).toEqual({ ok: false, problem: "Enter a date as year-month-day." });
    expect(parsed(P.date, "2026-02-30")).toEqual({ ok: false, problem: "Enter a date as year-month-day." });
    expect(parsed(P.url, "not a url")).toEqual({ ok: false, problem: "Enter a web address." });
    expect(parsed(P.url, "javascript:alert(1)")).toEqual({ ok: false, problem: "Enter a web address." });
    expect(parsed(P.person, "Grace")).toEqual({ ok: false, problem: "Nobody in this workspace is called Grace." });
    expect(parsed(P.formula, "1")).toEqual({ ok: false, problem: "Total isn't edited here." });
  });

  it("shows a value of another type plainly, and says it doesn't fit the property yet", () => {
    for (const [p, v] of [
      [P.number, "12 apples"],
      [P.checkbox, "yes"],
      [P.date, 20261210],
      [P.select, "o_gone"],
      [P.multi, "o_todo"],
      [P.person, 5],
    ] as Array<[Property, unknown]>) {
      expect(fits(p, v, PEOPLE), `${p.type}`).toBe(false);
    }
    expect(cellText(P.number, "12 apples", PEOPLE)).toBe("12 apples");
    expect(cellText(P.checkbox, "yes", PEOPLE)).toBe("yes");
    expect(cellText(P.date, 20261210, PEOPLE)).toBe("20261210");
    expect(cellText(P.date, "not a date", PEOPLE)).toBe("not a date");
    expect(cellText(P.select, 7, PEOPLE)).toBe("7");
    expect(cellText(P.multi, "o_todo", PEOPLE)).toBe("o_todo");
    expect(cellText(P.person, 5, PEOPLE)).toBe("5");
    expect(cellText(P.formula, { result: 1 }, PEOPLE)).toBe('{"result":1}');
  });
});

describe("edge cases", () => {
  it("clears a cell on blank input, but keeps text's own spaces", () => {
    for (const p of [P.number, P.select, P.multi, P.date, P.checkbox, P.person, P.url]) expect(value(p, "   "), p.type).toBeNull();
    expect(value(P.text, "")).toBeNull();
    expect(value(P.text, "  padded  ")).toBe("  padded  ");
    expect(value(P.multi, " , ,")).toBeNull();
    expect(fits(P.number, null, PEOPLE)).toBe(true);
    expect(fits(P.number, undefined, PEOPLE)).toBe(true);
    expect(cellText(P.number, null, PEOPLE)).toBe("");
    expect(editText(P.text, undefined, PEOPLE)).toBe("");
  });

  it("takes text up to the server's limit and no further, Unicode included", () => {
    expect(value(P.text, "x".repeat(MAX_TEXT))).toHaveLength(MAX_TEXT);
    expect(parsed(P.text, "x".repeat(MAX_TEXT + 1))).toEqual({ ok: false, problem: "Text can be at most 10,000 characters." });
    expect(value(P.text, "Été 🌞 日本")).toBe("Été 🌞 日本");
  });

  it("lists a repeated option once, and picks an exact name before one that differs by case", () => {
    expect(parsed(P.multi, "Done, Done, Blocked, Blocked")).toEqual({ ok: true, value: ["o_done", "Blocked"], newOptions: ["Blocked"] });
    expect(parsed(P.select, "done")).toEqual({ ok: true, value: "done", newOptions: ["done"] });
    const twins = [
      { id: "u_1", name: "sam" },
      { id: "u_2", name: "Sam" },
    ];
    expect(parseCell(P.person, "Sam", twins)).toEqual({ ok: true, value: "u_2", newOptions: [] });
    expect(parseCell(P.person, "SAM", twins)).toEqual({ ok: true, value: "u_1", newOptions: [] });
  });

  it("shows a person with no name, or one no longer here, as someone, and an option gone as nothing", () => {
    expect(cellText(P.person, "u_blank", PEOPLE)).toBe("Someone");
    expect(cellText(P.person, "u_gone", PEOPLE)).toBe("Someone");
    expect(cellText(P.select, "o_gone", PEOPLE)).toBe("");
    expect(cellText(P.multi, ["o_gone", "o_done"], PEOPLE)).toBe("Done");
    expect(cellText(P.text, "x", PEOPLE)).toBe("x");
  });

  it("reads a percent without its sign as the fraction typed, and a leap day only in a leap year", () => {
    expect(value(P.percent, "45")).toBe(45);
    expect(value(P.number, "45%")).toBe(45);
    expect(value(P.date, "2028-02-29")).toBe("2028-02-29");
    expect(parsed(P.date, "2027-02-29").ok).toBe(false);
    expect(value(P.checkbox, "x")).toBe(true);
    expect(value(P.number, ".5")).toBe(0.5);
  });

  it("names every type", () => {
    expect(Object.keys(TYPE_NAMES).sort()).toEqual(["checkbox", "date", "formula", "multiSelect", "number", "person", "relation", "rollup", "select", "text", "url"]);
  });
});

describe("an imported percentage", () => {
  it("positive: shows as it was written in the file, and typing it again changes nothing", () => {
    const cells = ["45%", "7%", "28.7%", "0.1%", "100%", "250%", "-12.5%", "0%", "33.3333%"];
    const read = inferColumn("Share", cells);
    const property = propertyFor("p_share", "Share", read, String);
    expect(cells.map((c) => cellText(property, read.convert(c), PEOPLE))).toEqual(cells);
    for (const cell of cells) expect(value(property, cell), cell).toBeCloseTo(read.convert(cell) as number, 12);
  });
});
