import { blockTypes } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { generateDocument, MAX_BLOCKS, rng } from "./fixtures.ts";
import { parseDoc } from "./validate.ts";

type Block = { type: string; content?: Block[]; marks?: { type: string }[] };
const top = (blocks: number, seed?: number) =>
  (generateDocument(seed === undefined ? { blocks } : { blocks, seed }) as { content: Block[] }).content;

describe("rng", () => {
  describe("positive", () => {
    it("is deterministic per seed and stays in [0, 1)", () => {
      const a = rng(42);
      const b = rng(42);
      for (let i = 0; i < 1000; i++) {
        const x = a();
        expect(x).toBe(b());
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThan(1);
      }
    });
  });

  describe("negative", () => {
    it("gives different sequences for different seeds", () => {
      expect([rng(1)(), rng(1)()]).toEqual([rng(1)(), rng(1)()]);
      expect(rng(1)()).not.toBe(rng(2)());
    });
  });

  describe("edge cases", () => {
    it("produces exact first values for seed 0 and negative seeds", () => {
      expect(rng(0)()).toBe(0.26642920868471265);
      expect(rng(-1)()).toBe(0.8964226141106337);
    });

    it("truncates fractional seeds toward zero (generateDocument rejects them before this)", () => {
      expect(rng(1.7)()).toBe(rng(1)());
    });

    // KNOWN LIMITATION: seeds are reduced modulo 2^32 (seed >>> 0), so seeds that differ by 2^32 alias:
    // 0 and 2^32 give the same sequence, and -1, 2^32 - 1 and Number.MAX_SAFE_INTEGER all do too.
    // Acceptable: rng only drives test and benchmark fixtures, where 2^32 distinct seeds is plenty.
    it("aliases seeds that are equal modulo 2^32", () => {
      const first5 = (seed: number) => {
        const r = rng(seed);
        return Array.from({ length: 5 }, () => r());
      };
      expect(first5(2 ** 32)).toEqual(first5(0));
      expect(first5(4294967295)).toEqual(first5(-1));
      expect(first5(Number.MAX_SAFE_INTEGER)).toEqual(first5(-1));
    });

    it("keeps independent generators independent when calls are interleaved", () => {
      const a = rng(9);
      const b = rng(9);
      const aFirst = a();
      a();
      expect(b()).toBe(aFirst);
    });
  });
});

describe("generateDocument", () => {
  describe("positive", () => {
    it("generates the 5,000-block benchmark page, valid in our schema", () => {
      const json = generateDocument({ blocks: 5000 });
      const doc = parseDoc(json);
      expect(doc.childCount).toBe(5000);
    });

    it("includes every MVP block type in the first blocks", () => {
      expect(top(blockTypes.length).map((b) => b.type)).toEqual([...blockTypes]);
    });

    it("is mostly paragraphs at scale, with every type represented", () => {
      const types = top(5000).map((b) => b.type);
      const share = types.filter((t) => t === "paragraph").length / types.length;
      expect(share).toBeGreaterThan(0.5);
      expect(share).toBeLessThan(0.7);
      expect(new Set(types)).toEqual(new Set(blockTypes));
    });

    it("mixes in bold text, links and mentions", () => {
      const inline = JSON.stringify(generateDocument({ blocks: 500 }));
      expect(inline).toContain('"bold"');
      expect(inline).toContain('"link"');
      expect(inline).toContain('"mention"');
    });

    it("is deterministic for a seed and defaults the seed to 1", () => {
      expect(generateDocument({ blocks: 200, seed: 7 })).toEqual(generateDocument({ blocks: 200, seed: 7 }));
      expect(generateDocument({ blocks: 50 })).toEqual(generateDocument({ blocks: 50, seed: 1 }));
    });

  });

  describe("negative", () => {
    it.each([[0], [-1], [1.5], [MAX_BLOCKS + 1], [Number.NaN]])("rejects blocks = %s", (blocks) => {
      expect(() => generateDocument({ blocks })).toThrow(RangeError);
    });

    it("rejects a non-integer seed", () => {
      expect(() => generateDocument({ blocks: 10, seed: 0.5 })).toThrow(/seed must be an integer/);
    });

    it("produces different documents for different seeds", () => {
      expect(generateDocument({ blocks: 200, seed: 1 })).not.toEqual(generateDocument({ blocks: 200, seed: 2 }));
    });

    it("never produces duplicate block ids (parseDoc would reject them)", () => {
      expect(() => parseDoc(generateDocument({ blocks: 3000, seed: 99 }))).not.toThrow();
    });
  });

  describe("edge cases", () => {
    it("generates exactly one paragraph for blocks = 1 with the default seed", () => {
      expect(generateDocument({ blocks: 1 })).toEqual({
        type: "doc",
        content: [{ type: "paragraph", attrs: { id: "b1-0" }, content: [{ type: "text", text: "plan notes risk risk budget design metric draft risk" }] }],
      });
    });

    it("accepts the largest size, valid in our schema (generated once: it is the slow test)", () => {
      const json = generateDocument({ blocks: MAX_BLOCKS }) as { content: Block[] };
      expect(json.content).toHaveLength(MAX_BLOCKS);
      expect(json.content.slice(0, blockTypes.length).map((b) => b.type)).toEqual([...blockTypes]);
      expect(parseDoc(json).childCount).toBe(MAX_BLOCKS);
    }, 60_000);

    it("starts random mixing right after every type has appeared once", () => {
      const types = top(blockTypes.length + 1, 1).map((b) => b.type);
      expect(types).toEqual([...blockTypes, "divider"]);
      expect(parseDoc(generateDocument({ blocks: blockTypes.length + 1 })).childCount).toBe(blockTypes.length + 1);
    });

    it("accepts seed 0 and puts it in the ids", () => {
      expect(generateDocument({ blocks: 1, seed: 0 })).toEqual({
        type: "doc",
        content: [{ type: "paragraph", attrs: { id: "b0-0" }, content: [{ type: "text", text: "plan launch review draft notes" }] }],
      });
    });

    it("accepts negative seeds, producing valid ids with a minus sign", () => {
      const json = generateDocument({ blocks: 2, seed: -5 });
      expect(json).toEqual({
        type: "doc",
        content: [
          { type: "paragraph", attrs: { id: "b-5-0" }, content: [{ type: "text", text: "plan risk owner risk sprint notes design" }] },
          {
            type: "heading",
            attrs: { id: "b-5-1", level: 3 },
            content: [{ type: "text", text: "owner draft plan plan metric " }, { type: "mention", attrs: { kind: "user", targetId: "u1" } }],
          },
        ],
      });
      expect(parseDoc(json).childCount).toBe(2);
    });

    it("accepts seed Number.MAX_SAFE_INTEGER", () => {
      expect(generateDocument({ blocks: 1, seed: Number.MAX_SAFE_INTEGER })).toEqual({
        type: "doc",
        content: [
          {
            type: "paragraph",
            attrs: { id: "b9007199254740991-0" },
            content: [{ type: "text", text: "launch metric risk sprint notes metric draft review risk sprint launch" }],
          },
        ],
      });
    });

    // KNOWN LIMITATION: because rng reduces seeds modulo 2^32, distinct seeds such as -1 and
    // Number.MAX_SAFE_INTEGER (or 0 and 2^32) generate identical content; only the id prefix differs.
    // Acceptable: these are synthetic fixtures; nobody relies on seeds beyond 32 bits being distinct.
    it("generates the same content for seeds that alias modulo 2^32", () => {
      const strip = (seed: number) => JSON.stringify(generateDocument({ blocks: 30, seed })).replaceAll(`"b${seed}-`, '"b?-');
      expect(strip(Number.MAX_SAFE_INTEGER)).toBe(strip(-1));
      expect(strip(2 ** 32)).toBe(strip(0));
    });

    // KNOWN LIMITATION: integer seeds beyond MAX_SAFE_INTEGER are accepted and stringify in exponent form,
    // so block ids look like "b1e+300-0". Acceptable: fixture-only ids, still unique and valid in parseDoc.
    it("accepts a huge integer seed and writes it in exponent form in ids", () => {
      const json = generateDocument({ blocks: 1, seed: 1e300 }) as { content: { attrs: { id: string } }[] };
      expect(json.content[0]?.attrs.id).toBe("b1e+300-0");
    });

    it.each([[Number.POSITIVE_INFINITY], [Number.NaN]])("rejects the non-finite seed %s", (seed) => {
      expect(() => generateDocument({ blocks: 1, seed })).toThrow(/seed must be an integer/);
    });

    it.each([[Number.POSITIVE_INFINITY], ["5" as unknown as number]])("rejects blocks = %j", (blocks) => {
      expect(() => generateDocument({ blocks })).toThrow(/blocks must be an integer from 1 to 100000/);
    });

    it("treats an explicit undefined seed (from untyped callers) as the default seed", () => {
      const options = { blocks: 20, seed: undefined } as unknown as { blocks: number };
      expect(generateDocument(options)).toEqual(generateDocument({ blocks: 20, seed: 1 }));
    });

    it("leaves no state behind after a rejected call", () => {
      const before = generateDocument({ blocks: 25, seed: 4 });
      expect(() => generateDocument({ blocks: 0, seed: 4 })).toThrow(RangeError);
      expect(() => generateDocument({ blocks: 25, seed: 4.5 })).toThrow(RangeError);
      expect(generateDocument({ blocks: 25, seed: 4 })).toEqual(before);
    });
  });
});
