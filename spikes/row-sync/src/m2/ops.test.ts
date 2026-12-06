import { describe, expect, it } from "vitest";
import { BadRequest, canonical, hashOp, MAX_OPS, parseUpload } from "./ops.ts";

const meta = (opId = "o1", createdAt = 1) => JSON.stringify({ opId, createdAt });
const one = (extra: Record<string, unknown> = {}) => ({ op: "PATCH", table: "page", id: "p1", data: { title: "x" }, metadata: meta(), ...extra });

describe("positive", () => {
  it("parses an upload and takes opId and createdAt from the metadata", () => {
    const parsed = parseUpload({ installId: "i1", ops: [one(), { op: "DELETE", table: "guest_page", id: "u:p2", metadata: meta("o2", 5) }] });
    expect(parsed.installId).toBe("i1");
    expect(parsed.ops.map(({ hash: _, ...o }) => o)).toEqual([
      { op: "PATCH", table: "page", id: "p1", data: { title: "x" }, opId: "o1", createdAt: 1 },
      { op: "DELETE", table: "guest_page", id: "u:p2", data: {}, opId: "o2", createdAt: 5 },
    ]);
  });

  it("hashes an operation by content, not key order or metadata", () => {
    const a = parseUpload({ installId: "i", ops: [one({ data: { title: "x", icon: "y" } })] }).ops[0]!;
    const b = parseUpload({ installId: "i", ops: [one({ data: { icon: "y", title: "x" }, metadata: meta("other", 99) })] }).ops[0]!;
    expect(a.hash).toBe(b.hash);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashOp({ op: "PATCH", table: "page", id: "p1", data: { title: "z" } })).not.toBe(a.hash);
  });
});

describe("negative", () => {
  it.each([
    [null, "installId is required"],
    [{ installId: "has space", ops: [one()] }, "installId is required"],
    [{ installId: "i", ops: [] }, "ops must be a non-empty array"],
    [{ installId: "i", ops: "x" }, "ops must be a non-empty array"],
    [{ installId: "i", ops: [one({ op: "MERGE" })] }, "op must be PUT, PATCH or DELETE"],
    [{ installId: "i", ops: [one({ table: "db_row" })] }, "unknown table"],
    [{ installId: "i", ops: [one({ id: "" })] }, "id is malformed"],
    [{ installId: "i", ops: [one({ data: [1] })] }, "data must be an object"],
    [{ installId: "i", ops: [one({ metadata: undefined })] }, "metadata is required"],
    [{ installId: "i", ops: [one({ metadata: "{not json" })] }, "metadata must be JSON"],
    [{ installId: "i", ops: [one({ metadata: JSON.stringify({ createdAt: 1 }) })] }, "metadata.opId is required"],
    [{ installId: "i", ops: [one({ metadata: JSON.stringify({ opId: "o" }) })] }, "metadata.createdAt must be a time in ms"],
    [{ installId: "i", ops: [one(), one({ id: "p2" })] }, "opId o1 appears twice"],
  ])("refuses %j: %s", (body, message) => {
    expect(() => parseUpload(body)).toThrow(BadRequest);
    expect(() => parseUpload(body)).toThrow(message);
  });
});

describe("edge cases", () => {
  it("accepts exactly the maximum number of operations and refuses one more", () => {
    const ops = (n: number) => Array.from({ length: n }, (_, i) => one({ metadata: meta(`o${i}`) }));
    expect(parseUpload({ installId: "i", ops: ops(MAX_OPS) }).ops).toHaveLength(MAX_OPS);
    expect(() => parseUpload({ installId: "i", ops: ops(MAX_OPS + 1) })).toThrow("at most 1000 operations");
  });

  it("canonicalizes nested values, nulls and Unicode the same way every time", () => {
    expect(canonical({ b: [1, { d: null, c: "é" }], a: undefined })).toBe('{"a":null,"b":[1,{"c":"é","d":null}]}');
    expect(canonical("名前")).toBe('"名前"');
  });

  it("treats a missing data object as empty, and a null metadata as missing", () => {
    expect(parseUpload({ installId: "i", ops: [one({ data: undefined })] }).ops[0]!.data).toEqual({});
    expect(() => parseUpload({ installId: "i", ops: [one({ metadata: "null" })] })).toThrow("metadata.opId is required");
  });
});
