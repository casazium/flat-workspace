import { describe, expect, it } from "vitest";
import { BadRequest, canonical, hashOp, MAX_KEEP_LINKS, MAX_OPS, parseUpload } from "./parse.ts";

/** The upload's request format, without a database (M2 PRs 8a and 8b). */

const meta = (opId: string, createdAt = 1_000) => JSON.stringify({ opId, createdAt });
const op = (extra: Record<string, unknown> = {}) => ({ op: "PATCH", table: "page", id: "p1", data: { title: "x" }, metadata: meta("o1"), ...extra });

describe("positive", () => {
  it("parses a request into operations with their op id, time and hash", () => {
    const upload = parseUpload({ installId: "install-1", ops: [op(), op({ op: "PUT", id: "p2", metadata: meta("o2", 5) })] });
    expect(upload.installId).toBe("install-1");
    expect(upload.ops.map((o) => [o.op, o.id, o.opId, o.createdAt])).toEqual([
      ["PATCH", "p1", "o1", 1_000],
      ["PUT", "p2", "o2", 5],
    ]);
    expect(upload.ops[0]!.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes the operation, not its metadata or key order, so a retry with the same change matches", () => {
    const a = parseUpload({ installId: "i", ops: [op({ data: { title: "x", icon: "y" }, metadata: meta("o1", 1) })] }).ops[0]!;
    const b = parseUpload({ installId: "i", ops: [op({ data: { icon: "y", title: "x" }, metadata: meta("o1", 2) })] }).ops[0]!;
    expect(a.hash).toBe(b.hash);
    expect(hashOp({ op: "PATCH", table: "page", id: "p1", data: { title: "z" } })).not.toBe(a.hash);
  });

  it("hashes a new page the same whether or not it names its maker, and nothing else so (decision 0134)", () => {
    const hash = (over: Record<string, unknown>, data: Record<string, unknown>) => parseUpload({ installId: "i", ops: [op({ op: "PUT", data, ...over })] }).ops[0]!.hash;
    expect(hash({}, { title: "x", created_by: "u1" })).toBe(hash({}, { title: "x" }));
    expect(hash({}, { title: "x", created_by: "u1" })).not.toBe(hash({}, { title: "y", created_by: "u1" }));
    for (const over of [{ op: "PATCH" }, { table: "page_link" }]) expect(hash(over, { title: "x", created_by: "u1" })).not.toBe(hash(over, { title: "x" }));
  });

  it("takes shares and memberships, and the links a removal keeps, which count in the hash", () => {
    const removal = (keepLinks?: string[]) =>
      parseUpload({ installId: "i", ops: [{ op: "DELETE", table: "workspace_member", id: "u1:w1", metadata: JSON.stringify({ opId: "o1", createdAt: 1, ...(keepLinks ? { keepLinks } : {}) }) }] }).ops[0]!;
    expect(removal(["l1", "l2"])).toMatchObject({ table: "workspace_member", keepLinks: ["l1", "l2"] });
    expect(removal(["l1"]).hash).not.toBe(removal(["l1", "l2"]).hash);
    expect(removal().hash).not.toBe(removal([]).hash);
    expect(removal()).not.toHaveProperty("keepLinks");
    expect(parseUpload({ installId: "i", ops: [op({ table: "page_share", id: "u1:p1" })] }).ops[0]!.table).toBe("page_share");
  });

  it("takes links and the workspace row (M2 PR 12a)", () => {
    for (const table of ["page_link", "workspace"]) expect(parseUpload({ installId: "i", ops: [op({ table, id: "x1" })] }).ops[0]!.table).toBe(table);
  });

  it("accepts guests' rows and a DELETE without data", () => {
    const upload = parseUpload({ installId: "i", ops: [{ op: "DELETE", table: "guest_page", id: "u1:p1", metadata: meta("o1") }] });
    expect(upload.ops[0]).toMatchObject({ table: "guest_page", data: {} });
  });
});

describe("negative", () => {
  it.each([
    ["not an object", []],
    ["no install id", { ops: [op()] }],
    ["an install id with a space", { installId: "a b", ops: [op()] }],
    ["an unknown field", { installId: "i", ops: [op()], extra: 1 }],
    ["no operations", { installId: "i", ops: [] }],
    ["operations that aren't a list", { installId: "i", ops: {} }],
    ["an operation that isn't an object", { installId: "i", ops: [null] }],
    ["an unknown op", { installId: "i", ops: [op({ op: "UPSERT" })] }],
    ["an unknown table", { installId: "i", ops: [op({ table: "profile" })] }],
    ["a malformed id", { installId: "i", ops: [op({ id: "has space" })] }],
    ["data that isn't an object", { installId: "i", ops: [op({ data: [1] })] }],
    ["no metadata", { installId: "i", ops: [op({ metadata: undefined })] }],
    ["metadata that isn't JSON", { installId: "i", ops: [op({ metadata: "{" })] }],
    ["metadata as an object, not a string", { installId: "i", ops: [op({ metadata: { opId: "o", createdAt: 1 } })] }],
    ["no op id", { installId: "i", ops: [op({ metadata: JSON.stringify({ createdAt: 1 }) })] }],
    ["a time that isn't a number", { installId: "i", ops: [op({ metadata: JSON.stringify({ opId: "o", createdAt: "now" }) })] }],
    ["a negative time", { installId: "i", ops: [op({ metadata: meta("o", -1) })] }],
    ["a fractional time", { installId: "i", ops: [op({ metadata: meta("o", 1.5) })] }],
    ["the same op id twice", { installId: "i", ops: [op(), op()] }],
    ["kept links that aren't a list", { installId: "i", ops: [op({ metadata: JSON.stringify({ opId: "o", createdAt: 1, keepLinks: "l1" }) })] }],
    ["a kept link twice", { installId: "i", ops: [op({ metadata: JSON.stringify({ opId: "o", createdAt: 1, keepLinks: ["l1", "l1"] }) })] }],
    ["a kept link that isn't an id", { installId: "i", ops: [op({ metadata: JSON.stringify({ opId: "o", createdAt: 1, keepLinks: ["a b"] }) })] }],
  ])("refuses %s", (_, body) => {
    expect(() => parseUpload(body)).toThrow(BadRequest);
  });
});

describe("edge cases", () => {
  it("takes exactly the most operations, and refuses one more", () => {
    const ops = (k: number) => Array.from({ length: k }, (_, i) => op({ metadata: meta(`o${i}`) }));
    expect(parseUpload({ installId: "i", ops: ops(MAX_OPS) }).ops).toHaveLength(MAX_OPS);
    expect(() => parseUpload({ installId: "i", ops: ops(MAX_OPS + 1) })).toThrow(/at most 1000/);
  });

  it("takes ids of one and 200 characters, and refuses 201", () => {
    for (const id of ["x", "y".repeat(200)]) expect(parseUpload({ installId: "i", ops: [op({ id })] }).ops[0]!.id).toBe(id);
    expect(() => parseUpload({ installId: "i", ops: [op({ id: "z".repeat(201) })] })).toThrow(BadRequest);
  });

  it("takes exactly the most kept links, and refuses one more", () => {
    const keep = (k: number) => op({ metadata: JSON.stringify({ opId: "o", createdAt: 1, keepLinks: Array.from({ length: k }, (_, i) => `l${i}`) }) });
    expect(parseUpload({ installId: "i", ops: [keep(MAX_KEEP_LINKS)] }).ops[0]!.keepLinks).toHaveLength(MAX_KEEP_LINKS);
    expect(() => parseUpload({ installId: "i", ops: [keep(MAX_KEEP_LINKS + 1)] })).toThrow(/keepLinks/);
  });

  it("writes canonical JSON for nested values, Unicode and undefined", () => {
    expect(canonical({ b: [1, { d: 2, c: "é" }], a: null })).toBe('{"a":null,"b":[1,{"c":"é","d":2}]}');
    expect(canonical(undefined)).toBe("null");
  });

  it("takes the parts a change names for cells and views alone, in their edits, and tells two by them", () => {
    const props = (table: string, kind: string, list: unknown) => op({ op: kind, table, ...(kind === "DELETE" ? {} : { data: { view: "{}" } }), metadata: JSON.stringify({ opId: "o", createdAt: 1, props: list }) });
    for (const table of ["row_values", "database_view"]) {
      expect(parseUpload({ installId: "i", ops: [props(table, "PATCH", ["name", "width:title"])] }).ops[0]!.props).toEqual(["name", "width:title"]);
      for (const kind of ["PUT", "DELETE"]) expect(() => parseUpload({ installId: "i", ops: [props(table, kind, ["name"])] })).toThrow(/cells and views/);
      for (const list of [[], "name", ["na me"], Array.from({ length: 201 }, (_, i) => `p${i}`)]) expect(() => parseUpload({ installId: "i", ops: [props(table, "PATCH", list)] })).toThrow(BadRequest);
    }
    for (const table of ["page", "database_property"]) expect(() => parseUpload({ installId: "i", ops: [props(table, "PATCH", ["name"])] })).toThrow(/cells and views/);
    const hash = (list: string[]) => parseUpload({ installId: "i", ops: [props("database_view", "PATCH", list)] }).ops[0]!.hash;
    expect(hash(["name"])).not.toBe(hash(["sorts"]));
  });
});
