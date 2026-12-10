import { describe, expect, it } from "vitest";
import { BadRequest, hashOp, MAX_OPS, MAX_PROPS, parseUpload } from "./ops.ts";

const meta = (extra: Record<string, unknown> = {}) => JSON.stringify({ opId: "o1", createdAt: 1, ...extra });
const one = (o: Record<string, unknown> = {}, m: Record<string, unknown> = {}) => ({
  installId: "i1",
  ops: [{ op: "PATCH", table: "row_values", id: "r1", data: { cells: "{}" }, metadata: meta(m), ...o }],
});

describe("positive", () => {
  it("parses each table's writes with the contract's metadata", () => {
    const u = parseUpload(one({}, { props: ["p1", "p2"] }));
    expect(u.ops[0]).toMatchObject({ op: "PATCH", table: "row_values", id: "r1", opId: "o1", createdAt: 1, props: ["p1", "p2"] });
    const d = parseUpload(one({ table: "formula_definition", data: { source: "1" } }, { baseRev: 3, afterOpId: "o0" }));
    expect(d.ops[0]).toMatchObject({ baseRev: 3, afterOpId: "o0" });
    expect(parseUpload(one({ table: "database_property", op: "PUT" })).ops[0]!.table).toBe("database_property");
  });

  it("hashes the metadata that changes a write's meaning, not its opId or time", () => {
    const base = { op: "PATCH", table: "row_values", id: "r1", data: { cells: "{}" } };
    expect(hashOp({ ...base, props: ["a"] })).not.toBe(hashOp({ ...base, props: ["b"] }));
    expect(hashOp({ ...base, baseRev: 1 })).not.toBe(hashOp({ ...base, baseRev: 2 }));
    expect(hashOp({ ...base, afterOpId: "x" })).not.toBe(hashOp(base));
    expect(parseUpload(one({}, { opId: "o1", createdAt: 5 })).ops[0]!.hash).toBe(parseUpload(one({}, { opId: "o2", createdAt: 9 })).ops[0]!.hash);
  });
});

describe("negative", () => {
  it.each([
    ["an unknown table", one({ table: "page" })],
    ["props that aren't a list", one({}, { props: "p1" })],
    ["empty props", one({}, { props: [] })],
    ["a repeated prop", one({}, { props: ["p1", "p1"] })],
    ["a malformed prop", one({}, { props: ["p 1"] })],
    ["a negative baseRev", one({}, { baseRev: -1 })],
    ["a fractional baseRev", one({}, { baseRev: 1.5 })],
    ["afterOpId naming itself", one({}, { afterOpId: "o1" })],
    ["a malformed afterOpId", one({}, { afterOpId: 7 })],
    ["metadata that isn't JSON", one({ metadata: "{" })],
    ["no metadata", one({ metadata: undefined })],
    ["no opId", one({ metadata: JSON.stringify({ createdAt: 1 }) })],
    ["no createdAt", one({ metadata: JSON.stringify({ opId: "o1" }) })],
    ["an unknown op", one({ op: "MERGE" })],
    ["a malformed id", one({ id: "" })],
    ["array data", one({ data: [] })],
    ["no installId", { ops: one().ops }],
    ["no ops", { installId: "i1", ops: [] }],
  ])("refuses %s with BadRequest", (_, body) => {
    expect(() => parseUpload(body)).toThrow(BadRequest);
  });

  it("refuses an opId twice in one request", () => {
    const body = one();
    expect(() => parseUpload({ ...body, ops: [body.ops[0], body.ops[0]] })).toThrow(/appears twice/);
  });
});

describe("edge cases", () => {
  it(`accepts ${MAX_PROPS} props and refuses ${MAX_PROPS + 1}`, () => {
    const props = (k: number) => Array.from({ length: k }, (_, i) => `p${i}`);
    expect(parseUpload(one({}, { props: props(MAX_PROPS) })).ops[0]!.props).toHaveLength(MAX_PROPS);
    expect(() => parseUpload(one({}, { props: props(MAX_PROPS + 1) }))).toThrow(BadRequest);
  });

  it(`accepts ${MAX_OPS} operations and baseRev 0, and data left out`, () => {
    const ops = Array.from({ length: MAX_OPS }, (_, i) => ({ op: "DELETE", table: "row_values", id: `r${i}`, metadata: JSON.stringify({ opId: `o${i}`, createdAt: 1, baseRev: 0 }) }));
    const u = parseUpload({ installId: "i1", ops });
    expect(u.ops).toHaveLength(MAX_OPS);
    expect(u.ops[0]).toMatchObject({ data: {}, baseRev: 0 });
    expect(() => parseUpload({ installId: "i1", ops: [...ops, { ...ops[0], metadata: meta({ opId: "extra" }) }] })).toThrow(BadRequest);
  });

  it("leaves out metadata fields that weren't sent", () => {
    const op = parseUpload(one()).ops[0]!;
    expect("props" in op || "baseRev" in op || "afterOpId" in op).toBe(false);
  });
});
