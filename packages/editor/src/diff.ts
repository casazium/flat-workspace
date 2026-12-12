import { Fragment, type Node as PMNode } from "prosemirror-model";

/**
 * A version of a page beside the page now (M5 PR 4; docs/design/m5-comments.md, "Page history"), as one document to
 * read: the version, with the blocks written since put in where they are now, and what happened to each block since
 * marked. Blocks are matched by their ids, so a block that was edited is one changed block, not one gone and one new;
 * ones without an id are matched by what they say. Working from ids and text needs none of Yjs's own history, which
 * garbage collection removes.
 */
export type BlockChange = "changed" | "moved" | "removed" | "added";
/** A block of the document shown, and what has happened to it since the version. */
export type BlockMark = { from: number; to: number; change: BlockChange };
export type VersionDiff = { doc: PMNode; marks: BlockMark[] };

type Marks = Map<PMNode, BlockChange>;

const idOf = (node: PMNode): string | null => (node.attrs["id"] as string | null | undefined) ?? null;
/** Blocks inside it are compared one by one. A table's rows and cells have no ids, so a table is compared whole. */
const holdsBlocks = (node: PMNode): boolean => !node.isLeaf && !node.inlineContent && node.type.name !== "table";
/** An empty paragraph with no id: what a page nobody has written in reads as, and no news to anyone. */
const isBlank = (node: PMNode): boolean => idOf(node) === null && node.type.name === "paragraph" && node.childCount === 0;

const childrenOf = (node: PMNode): PMNode[] => Array.from({ length: node.childCount }, (_, i) => node.child(i));

/** A key for each block, different for each: its id, or what it says and how many have said it before. */
function keysOf(blocks: readonly PMNode[]): string[] {
  const seen = new Map<string, number>();
  return blocks.map((block) => {
    const id = idOf(block);
    if (id !== null) return `id ${id}`;
    const says = JSON.stringify(block.toJSON());
    const n = seen.get(says) ?? 0;
    seen.set(says, n + 1);
    return `${n} ${says}`;
  });
}

function byId(doc: PMNode): Map<string, PMNode> {
  const found = new Map<string, PMNode>();
  doc.descendants((node) => {
    const id = idOf(node);
    if (id !== null) found.set(id, node);
  });
  return found;
}

/** The longest run of increasing numbers in `values`, by their indexes: the blocks whose order didn't change. */
function longestRun(values: readonly number[]): number[] {
  const tails: number[] = [];
  const previous = new Array<number>(values.length).fill(-1);
  values.forEach((value, i) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (values[tails[mid]!]! < value) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous[i] = tails[low - 1]!;
    tails[low] = i;
  });
  const run: number[] = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) run.push(i);
  return run.reverse();
}

/** What a version's blocks became, and the blocks written since, for the reader to see in one page. */
export function diffVersion(version: PMNode, current: PMNode): VersionDiff {
  const marks: Marks = new Map();
  const then = byId(version);
  const now = byId(current);

  /** A block as it was, with what changed inside it marked. */
  function pair(was: PMNode, is: PMNode): PMNode {
    if (was.eq(is)) return was;
    if (was.type !== is.type || !holdsBlocks(was)) {
      marks.set(was, "changed");
      return was;
    }
    const merged = was.copy(Fragment.from(merge(childrenOf(was), childrenOf(is))));
    // Its own settings, such as a to-do's tick; its blocks are marked on their own.
    if (!was.hasMarkup(is.type, is.attrs)) marks.set(merged, "changed");
    return merged;
  }

  function merge(was: readonly PMNode[], is: readonly PMNode[]): PMNode[] {
    const place = new Map(keysOf(is).map((key, i) => [key, i]));
    const keys = keysOf(was);
    const shared = keys.flatMap((key, i) => (place.has(key) ? [{ i, at: place.get(key)! }] : []));
    const kept = longestRun(shared.map((s) => s.at)).map((k) => shared[k]!);
    const out: PMNode[] = [];
    const gone = (from: number, to: number) => {
      for (const block of was.slice(from, to)) {
        const id = idOf(block);
        const elsewhere = id === null ? undefined : now.get(id);
        if (elsewhere === undefined) {
          if (!isBlank(block)) marks.set(block, "removed");
          out.push(block);
          continue;
        }
        const merged = pair(block, elsewhere);
        if (!marks.has(merged)) marks.set(merged, "moved");
        out.push(merged);
      }
    };
    const written = (from: number, to: number) => {
      for (const block of is.slice(from, to)) {
        const id = idOf(block);
        // One that was somewhere else in the version is shown there.
        if (isBlank(block) || (id !== null && then.has(id))) continue;
        marks.set(block, "added");
        out.push(block);
      }
    };
    let i = 0;
    let at = 0;
    for (const k of [...kept, null]) {
      gone(i, k?.i ?? was.length);
      written(at, k?.at ?? is.length);
      if (k === null) break;
      out.push(pair(was[k.i]!, is[k.at]!));
      i = k.i + 1;
      at = k.at + 1;
    }
    return out;
  }

  const doc = version.copy(Fragment.from(merge(childrenOf(version), childrenOf(current))));
  const found: BlockMark[] = [];
  doc.descendants((node, pos) => {
    const change = marks.get(node);
    if (change !== undefined) found.push({ from: pos, to: pos + node.nodeSize, change });
    return holdsBlocks(node);
  });
  return { doc, marks: found };
}
