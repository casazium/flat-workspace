import type { Property } from "@workspace/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { cellProblem, convertCell, MAX_TEXT, MAX_URL, WRITABLE, type WritableType } from "./cells.ts";
import { convertOne } from "./databases.ts";

/** Cells checked and converted (cells.ts; M3 PR 2), by example and by property against every pair of writable types. */

const pid = (name: string) => `p_${name.padEnd(22, "_")}`;
const base = (type: string, extra: Record<string, unknown> = {}) => ({ id: pid(type), name: type, version: 0, deletedAt: null, type, ...extra }) as Property;
const OPTIONS = [
  { id: "o_red", name: "Red" },
  { id: "o_green", name: "Green" },
  { id: "o_blue", name: "Blue" },
];
const P: Record<WritableType, Property> = {
  text: base("text"),
  number: base("number", { format: "plain" }),
  select: base("select", { options: OPTIONS }),
  multiSelect: base("multiSelect", { options: OPTIONS }),
  date: base("date"),
  checkbox: base("checkbox"),
  person: base("person"),
  url: base("url"),
};
const MEMBERS = new Set(["u_ann", "u_bo"]);
const problem = (type: WritableType, value: unknown) => cellProblem(P[type], value, MEMBERS);
const convert = (from: WritableType, to: WritableType, value: unknown) => convertCell(P[from], P[to], value, MEMBERS);

/** Values valid for each type, as stored. */
const valid: Record<WritableType, fc.Arbitrary<unknown>> = {
  text: fc.string({ maxLength: 40 }),
  number: fc.double({ noNaN: true, noDefaultInfinity: true }),
  select: fc.constantFrom(...OPTIONS.map((o) => o.id)),
  multiSelect: fc.uniqueArray(fc.constantFrom(...OPTIONS.map((o) => o.id)), { minLength: 1, maxLength: 3 }),
  date: fc.date({ min: new Date("1900-01-01"), max: new Date("2999-12-31"), noInvalidDate: true }).map((d) => d.toISOString().slice(0, 10)),
  checkbox: fc.boolean(),
  person: fc.constantFrom(...MEMBERS),
  url: fc.webUrl({ withFragments: false, withQueryParameters: false }).filter((u) => u.length <= MAX_URL),
};
const types = fc.constantFrom(...WRITABLE);

describe("positive", () => {
  it("takes a value of every type, and null for any", () => {
    const good: Record<WritableType, unknown> = {
      text: "hello",
      number: -1.5,
      select: "o_red",
      multiSelect: ["o_red", "o_blue"],
      date: "2026-12-10",
      checkbox: false,
      person: "u_ann",
      url: "https://example.test/a",
    };
    for (const t of WRITABLE) {
      expect(problem(t, good[t]), t).toBeNull();
      expect(problem(t, null), t).toBeNull();
    }
    expect(problem("date", "2026-12-10T09:30:00.123+02:00")).toBeNull();
    expect(problem("url", "mailto:someone@example.test")).toBeNull();
  });

  it("converts as a person would read the value", () => {
    expect(convert("text", "number", " 42.5 ")).toEqual({ ok: true, value: 42.5 });
    expect(convert("number", "text", 1e21)).toEqual({ ok: true, value: "1e+21" });
    expect(convert("select", "text", "o_green")).toEqual({ ok: true, value: "Green" });
    expect(convert("multiSelect", "text", ["o_red", "o_blue"])).toEqual({ ok: true, value: "Red, Blue" });
    expect(convert("text", "multiSelect", "Blue, Red")).toEqual({ ok: true, value: ["o_blue", "o_red"] });
    expect(convert("select", "multiSelect", "o_red")).toEqual({ ok: true, value: ["o_red"] });
    expect(convert("multiSelect", "select", ["o_blue"])).toEqual({ ok: true, value: "o_blue" });
    expect(convert("checkbox", "number", true)).toEqual({ ok: true, value: 1 });
    expect(convert("text", "checkbox", "Yes")).toEqual({ ok: true, value: true });
    expect(convert("number", "checkbox", 0)).toEqual({ ok: true, value: false });
  });

  it("brings back a value set aside once the type converts it again", () => {
    const away = convertOne(P.text, P.number, "abc", null, MEMBERS);
    expect(away).toEqual({ cell: null, kept: { property: P.text, value: "abc" } });
    expect(convertOne(P.number, P.text, null, away.kept, MEMBERS)).toEqual({ cell: "abc", kept: null });
  });

  it("property: a converted value is always one the new type takes", () => {
    fc.assert(
      fc.property(
        types.chain((from) => fc.tuple(fc.constant(from), types, valid[from])),
        ([from, to, value]) => {
          const c = convert(from, to, value);
          if (c.ok) expect(problem(to, c.value)).toBeNull();
        },
      ),
      { numRuns: 2_000 },
    );
  });

  it("property: converting to text and back gives the same value, for types written as text without loss", () => {
    for (const t of ["number", "select", "multiSelect", "date", "checkbox", "person", "url"] as const) {
      fc.assert(
        fc.property(valid[t], (value) => {
          const text = convert(t, "text", value);
          expect(text.ok).toBe(true);
          if (text.ok) expect(convert("text", t, text.value)).toEqual({ ok: true, value: Object.is(value, -0) ? 0 : value });
        }),
        { numRuns: 300 },
      );
    }
  });

  it("property: changing the type and back again restores every value, whatever the first change set aside", () => {
    fc.assert(
      fc.property(
        types.chain((from) => fc.tuple(fc.constant(from), types, valid[from])),
        ([from, to, value]) => {
          if (from === to) return;
          const there = convertOne(P[from], P[to], value, null, MEMBERS);
          const back = convertOne(P[to], P[from], there.cell, there.kept, MEMBERS);
          // A value that converted both ways may come back in its canonical form; one set aside comes back exactly.
          // (JSON has no -0, so a stored -0 is 0.)
          if (there.kept !== null) expect(back).toEqual({ cell: Object.is(value, -0) ? 0 : value, kept: null });
          else expect(problem(from, back.cell)).toBeNull();
        },
      ),
      { numRuns: 2_000 },
    );
  });
});

describe("negative", () => {
  it("refuses a wrong value of every type, with the property's name in the reason", () => {
    const bad: Record<WritableType, unknown[]> = {
      text: [1, true, ["a"], "x".repeat(MAX_TEXT + 1), "\uD800"],
      number: ["1", Infinity, NaN, true],
      select: ["o_none", 1, ["o_red"]],
      multiSelect: ["o_red", [], ["o_red", "o_red"], ["o_none"], [1]],
      date: ["2026-13-01", "10/12/2026", "2026-12-10T25:00", 20261210],
      checkbox: ["true", 1, "yes"],
      person: ["u_stranger", 1],
      url: ["javascript:alert(1)", "not a url", `https://example.test/${"a".repeat(MAX_URL)}`, "ftp://example.test", 5],
    };
    for (const t of WRITABLE) for (const v of bad[t]) expect(problem(t, v), `${t} ${JSON.stringify(v)}`).toMatch(new RegExp(`^${t}: .+ expected$`));
  });

  it("refuses cells of computed types, deleted properties and unknown ones", () => {
    expect(cellProblem(base("formula"), 1, MEMBERS)).toBe("formula cells aren't written directly");
    expect(cellProblem(base("relation", { targetDatabaseId: "d" }), null, MEMBERS)).toBe("relation cells aren't written directly");
    expect(cellProblem({ ...P.text, deletedAt: "2026-12-10T00:00:00.000Z" } as Property, "a", MEMBERS)).toBe("no such property");
    expect(cellProblem(undefined, "a", MEMBERS)).toBe("no such property");
  });

  it("says a value doesn't convert rather than guessing", () => {
    expect(convert("text", "number", "12 apples")).toEqual({ ok: false });
    expect(convert("text", "number", "0x10")).toEqual({ ok: false });
    expect(convert("text", "number", "Infinity")).toEqual({ ok: false });
    expect(convert("text", "select", "Purple")).toEqual({ ok: false });
    expect(convert("text", "multiSelect", "Red, Red")).toEqual({ ok: false });
    expect(convert("multiSelect", "select", ["o_red", "o_blue"])).toEqual({ ok: false });
    expect(convert("number", "checkbox", 2)).toEqual({ ok: false });
    expect(convert("text", "person", "u_stranger")).toEqual({ ok: false });
    expect(convert("text", "url", "javascript:void(0)")).toEqual({ ok: false });
    expect(convertCell(base("formula"), P.text, 1, MEMBERS)).toEqual({ ok: false });
    expect(convertCell(P.text, base("rollup"), "a", MEMBERS)).toEqual({ ok: false });
  });
});

describe("edge cases", () => {
  it("converts null to null between any two types, computed ones included", () => {
    expect(convertCell(base("formula"), P.text, null, MEMBERS)).toEqual({ ok: true, value: null });
    for (const t of WRITABLE) expect(convert("text", t, null)).toEqual({ ok: true, value: null });
  });

  it("carries options between selects by id, then by name, and drops duplicates a rename leaves", () => {
    const renamed = base("select", { options: [{ id: "o_new", name: "Red" }, { id: "o_green", name: "Verde" }] });
    expect(convertCell(P.select, renamed, "o_red", MEMBERS)).toEqual({ ok: true, value: "o_new" });
    expect(convertCell(P.select, renamed, "o_green", MEMBERS)).toEqual({ ok: true, value: "o_green" });
    expect(convertCell(P.select, renamed, "o_blue", MEMBERS)).toEqual({ ok: false });
    const merged = base("multiSelect", { options: [{ id: "o_one", name: "Red" }, { id: "o_red", name: "Blue" }] });
    expect(convertCell(P.multiSelect, merged, ["o_red", "o_blue"], MEMBERS)).toEqual({ ok: true, value: ["o_red"] });
  });

  it("keeps text exactly, blanks and Unicode included, but trims what it parses", () => {
    expect(convert("text", "text", "  a 🙂 ")).toEqual({ ok: true, value: "  a 🙂 " });
    expect(convert("text", "date", " 2026-12-10 ")).toEqual({ ok: true, value: "2026-12-10" });
    expect(convert("text", "number", "")).toEqual({ ok: false });
    expect(convert("text", "number", "-.5")).toEqual({ ok: true, value: -0.5 });
    expect(problem("text", "x".repeat(MAX_TEXT))).toBeNull();
  });

  it("keeps what a row set aside when the next change still can't convert it", () => {
    const kept = { property: P.text, value: "abc" };
    expect(convertOne(P.number, P.checkbox, null, kept, MEMBERS)).toEqual({ cell: null, kept });
    expect(convertOne(P.number, P.checkbox, null, null, MEMBERS)).toEqual({ cell: null, kept: null });
  });
});
