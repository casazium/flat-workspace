import type { Block, Inline, TableCell } from "./types.ts";

/** Helpers over the reader-neutral block form. All walks here are bounded by the readers' depth limit. */

export const textOf = (inlines: readonly Inline[]): string =>
  inlines
    .map((i) => {
      if (i.k === "text") return i.text;
      if (i.k === "break") return "\n";
      if (i.k === "bracket") return textOf(i.ordinary);
      return i.alt;
    })
    .join("");

/**
 * A block as lines of inline content, for places a block can't exist (table cells, past the depth limit).
 * Inline content stays inline, so links and images survive being flattened.
 */
export function blockInlines(block: Block): Inline[][] {
  switch (block.k) {
    case "paragraph":
    case "heading":
      return [block.children];
    case "code":
      return block.text.split("\n").map((text) => [{ k: "text", text, marks: [] }]);
    case "divider":
      return [];
    case "list":
      return block.items.flatMap((item) => item.flatMap(blockInlines));
    case "todo": {
      const [first = [], ...rest] = block.children.flatMap(blockInlines);
      return [[{ k: "text", text: block.checked ? "[x] " : "[ ] ", marks: [] }, ...first], ...rest];
    }
    case "table":
      return block.rows.map((row: TableCell[]) =>
        row.flatMap((cell, i) => {
          const parts = cell.blocks.flatMap(blockInlines).flatMap((line, l) => (l === 0 ? line : [{ k: "text" as const, text: " ", marks: [] }, ...line]));
          return i === 0 ? parts : [{ k: "text" as const, text: " | ", marks: [] }, ...parts];
        }),
      );
    default:
      return block.children.flatMap(blockInlines);
  }
}

export type ListEntry = { checked: boolean | null; blocks: Block[] };

/** A list's entries as blocks. Tasks become todo blocks, so a mixed list splits into runs. Returns whether it split. */
export function listBlocks(entries: readonly ListEntry[], ordered: boolean, start: number): { blocks: Block[]; split: boolean } {
  const blocks: Block[] = [];
  let run: Block[][] = [];
  let runStart = start;
  const flush = (next: number) => {
    if (run.length > 0) blocks.push({ k: "list", ordered, start: runStart, items: run });
    run = [];
    runStart = next;
  };
  entries.forEach((entry, index) => {
    if (entry.checked === null) {
      if (run.length === 0) runStart = start + index;
      run.push(entry.blocks);
    } else {
      flush(start + index + 1);
      blocks.push({ k: "todo", checked: entry.checked, children: entry.blocks });
    }
  });
  flush(start);
  const kinds = new Set(entries.map((e) => e.checked === null));
  // A numbered task has no number once it's a todo block.
  return { blocks, split: kinds.size > 1 || (ordered && entries.some((e) => e.checked !== null)) };
}
