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

    it("accepts the smallest and largest sizes", () => {
      expect(top(1)).toHaveLength(1);
      expect(parseDoc(generateDocument({ blocks: MAX_BLOCKS })).childCount).toBe(MAX_BLOCKS);
    }, 60_000);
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
});
