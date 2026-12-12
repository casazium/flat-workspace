import { describe, expect, it } from "vitest";
import { hashOf, targetOf } from "./target.ts";

describe("positive", () => {
  it("reads back the thread or block it wrote", () => {
    for (const target of [{ kind: "thread", id: "t_1" }, { kind: "block", id: "b/ü #=1" }] as const) expect(targetOf(hashOf(target))).toEqual(target);
    expect(hashOf({ kind: "block", id: "b_1" })).toBe("#block=b_1");
  });
});
describe("negative", () => {
  it("reads nothing from any other hash, or a broken one", () => {
    for (const hash of ["", "#", "#SECRET", "#page=p_1", "#thread=", "thread=t_1", "#thread=%E0%A4%A"]) expect(targetOf(hash), hash).toBeNull();
  });
});
describe("edge cases", () => {
  it("writes no hash for no target", () => {
    expect(hashOf(null)).toBe("");
  });
});
