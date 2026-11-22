import { blockTypes, type BlockType } from "@workspace/schema";

/**
 * Deterministic synthetic documents for benchmarks and tests, written in-house (CLAUDE.md: fixtures).
 * Output is plain JSON in our schema; Spike A loads it into Yjs for each editor.
 */

type Json = Record<string, unknown>;

/** mulberry32: small, fast, deterministic PRNG. Same seed, same document. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["plan", "review", "launch", "budget", "client", "draft", "notes", "design", "metric", "owner", "sprint", "risk"];

export const MAX_BLOCKS = 100_000;

export type GenerateOptions = { blocks: number; seed?: number };

export function generateDocument({ blocks, seed = 1 }: GenerateOptions): Json {
  if (!Number.isInteger(blocks) || blocks < 1 || blocks > MAX_BLOCKS) {
    throw new RangeError(`blocks must be an integer from 1 to ${MAX_BLOCKS}`);
  }
  if (!Number.isInteger(seed)) throw new RangeError("seed must be an integer");

  const random = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  let counter = 0;
  const id = () => `b${seed}-${counter++}`;

  const sentence = (min = 3, max = 12): Json[] => {
    const n = min + Math.floor(random() * (max - min + 1));
    const words = Array.from({ length: n }, () => pick(WORDS));
    const roll = random();
    if (roll < 0.15) {
      // Bold the second half. Split at least one word into each half: empty text nodes are invalid.
      const cut = Math.max(1, Math.floor(n / 2));
      return [
        { type: "text", text: `${words.slice(0, cut).join(" ")} ` },
        { type: "text", text: words.slice(cut).join(" "), marks: [{ type: "bold" }] },
      ];
    }
    if (roll < 0.25) {
      return [
        { type: "text", text: `${words.join(" ")} ` },
        { type: "mention", attrs: { kind: "user", targetId: `u${Math.floor(random() * 20)}` } },
      ];
    }
    if (roll < 0.3) {
      return [{ type: "text", text: words.join(" "), marks: [{ type: "link", attrs: { href: "https://example.com/doc" } }] }];
    }
    return [{ type: "text", text: words.join(" ") }];
  };
  const paragraph = (): Json => ({ type: "paragraph", attrs: { id: id() }, content: sentence() });
  const listItem = (): Json => ({ type: "listItem", attrs: { id: id() }, content: [paragraph()] });
  const cell = (header: boolean): Json => ({ type: "tableCell", attrs: { header }, content: [paragraph()] });

  const builders: Record<BlockType, () => Json> = {
    paragraph,
    heading: () => ({ type: "heading", attrs: { id: id(), level: 1 + Math.floor(random() * 3) }, content: sentence(2, 6) }),
    bulletList: () => ({ type: "bulletList", attrs: { id: id() }, content: [listItem(), listItem(), listItem()] }),
    orderedList: () => ({ type: "orderedList", attrs: { id: id(), start: 1 }, content: [listItem(), listItem()] }),
    todo: () => ({ type: "todo", attrs: { id: id(), checked: random() < 0.4 }, content: [paragraph()] }),
    toggle: () => ({ type: "toggle", attrs: { id: id() }, content: [paragraph(), paragraph()] }),
    quote: () => ({ type: "quote", attrs: { id: id() }, content: [paragraph()] }),
    code: () => ({
      type: "code",
      attrs: { id: id(), language: "ts" },
      content: [{ type: "text", text: `const ${pick(WORDS)} = ${Math.floor(random() * 100)};` }],
    }),
    callout: () => ({ type: "callout", attrs: { id: id(), icon: "info" }, content: [paragraph()] }),
    divider: () => ({ type: "divider", attrs: { id: id() } }),
    image: () => ({ type: "image", attrs: { id: id(), attachmentId: `att-${counter}`, alt: pick(WORDS) } }),
    file: () => ({ type: "file", attrs: { id: id(), attachmentId: `att-${counter}`, name: `${pick(WORDS)}.pdf` } }),
    table: () => ({
      type: "table",
      attrs: { id: id() },
      content: [
        { type: "tableRow", content: [cell(true), cell(true), cell(true)] },
        { type: "tableRow", content: [cell(false), cell(false), cell(false)] },
      ],
    }),
    pageLink: () => ({ type: "pageLink", attrs: { id: id(), pageId: `page-${Math.floor(random() * 500)}` } }),
    linkCard: () => ({ type: "linkCard", attrs: { id: id(), url: "https://example.com/article", title: pick(WORDS) } }),
  };

  // Every block type appears in the first blockTypes.length blocks; after that paragraphs dominate,
  // as in real pages, and other types are mixed in at random.
  const content = Array.from({ length: blocks }, (_, i) => {
    const type: BlockType =
      i < blockTypes.length ? (blockTypes[i] as BlockType) : random() < 0.55 ? "paragraph" : pick(blockTypes);
    return builders[type]();
  });
  return { type: "doc", content };
}
