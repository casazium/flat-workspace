import type { Node as PMNode } from "prosemirror-model";
import { updateYFragment, yXmlFragmentToProsemirror } from "y-prosemirror";
import * as Y from "yjs";
import { schema } from "./schema.ts";
import { parseDoc } from "./validate.ts";
import { BODY } from "./yjs.ts";

/**
 * Making a live body read as another document: a version restored (M5 PR 4, decision 0068) or a page imported again
 * (M4 PR 4, decision 0063). What someone else is writing at that moment, or wrote offline, is merged into the blocks it
 * was written in, so a block that is in both documents must stay the same Yjs element, and no block may become another.
 *
 * y-prosemirror's own `updateYFragment` pairs the blocks between the first and the last difference by their position. A
 * block added above another then turned each element after it into the block before, and deleted the last: words typed
 * in it offline were lost, and words typed in the others landed in the wrong block (decision 0070). So blocks are paired
 * here first, and y-prosemirror changes only what is inside a pair.
 */

/**
 * How the blocks of the two documents are told to be the same one. `id`: by block id, as for an earlier version of the
 * same page, where an id is one block. `content`: by what they say, for a page imported again and for a version from
 * before that: an imported block's id is only its position in the file, and a paragraph added on top gives every id
 * after it to another block.
 */
export type PairBy = "id" | "content";

/**
 * Makes a live body read as `json`, changing only the blocks that differ, in one transaction with `origin`. Throws
 * DocumentError for JSON that isn't a valid document, leaving the body as it was.
 */
export function replaceBody(ydoc: Y.Doc, json: unknown, origin: unknown = null, by: PairBy = "id"): void {
  const next = parseDoc(json);
  ydoc.transact(() => {
    const body = ydoc.getXmlFragment(BODY);
    change(ydoc, body, read(body), next, by, { likened: MAX_LIKENED });
  }, origin);
}

/** The body as it reads now, or null for one that is empty or can't be read, which is replaced as a whole. */
function read(body: Y.XmlFragment): PMNode | null {
  try {
    return yXmlFragmentToProsemirror(schema, body);
  } catch {
    return null;
  }
}

/** Makes `element`, which reads as `now`, read as `next`, a node of the same type. */
function change(ydoc: Y.Doc, element: Y.XmlFragment, now: PMNode | null, next: PMNode, by: PairBy, left: Left): void {
  if (now !== null && now.eq(next)) return;
  const inside = element.toArray();
  // Text and what stands in it, or a body whose elements don't match what it reads as: y-prosemirror's comparison.
  if (now === null || next.inlineContent || next.isLeaf || inside.length !== now.childCount || inside.some((child) => !(child instanceof Y.XmlElement))) {
    updateYFragment(ydoc, element, next, { mapping: new Map(), isOMark: new Map() });
    return;
  }
  if (element instanceof Y.XmlElement) setAttributes(element, next);
  const kept = inside as Y.XmlElement[];
  const pairs = pair(children(now), children(next), by, left);
  // From the end, so an element's index is still the one it had when the children were read.
  let before = next.childCount;
  // Blocks that go are deleted a stretch at a time: Yjs finds each place by walking the page.
  let going = 0;
  const remove = (at: number) => {
    if (going > 0) element.delete(at, going);
    going = 0;
  };
  for (let i = inside.length - 1; i >= 0; i--) {
    const to = pairs.get(i);
    if (to === undefined) {
      going++;
      continue;
    }
    remove(i + 1);
    insert(ydoc, element, kept[i]!, next, to + 1, before);
    change(ydoc, kept[i]!, now.child(i), next.child(to), by, left);
    before = to;
  }
  remove(0);
  insert(ydoc, element, null, next, 0, before);
}

const children = (node: PMNode): PMNode[] => Array.from({ length: node.childCount }, (_, i) => node.child(i));

function setAttributes(element: Y.XmlElement, next: PMNode): void {
  const had = element.getAttributes() as Record<string, unknown>;
  for (const [key, value] of Object.entries(next.attrs)) {
    if (value === null) {
      if (key in had) element.removeAttribute(key);
    } else if (had[key] !== value) element.setAttribute(key, value as string);
  }
  for (const key of Object.keys(had)) if (!(key in next.attrs)) element.removeAttribute(key);
}

/** Puts children `from` to `to` (not included) of `next` into `element` after `after`, or first. */
function insert(ydoc: Y.Doc, element: Y.XmlFragment, after: Y.XmlElement | null, next: PMNode, from: number, to: number): void {
  if (from >= to) return;
  const made = Array.from({ length: to - from }, (_, n) => next.child(from + n)).map((node) => ({ node, child: new Y.XmlElement(node.type.name) }));
  element.insertAfter(after, made.map((m) => m.child));
  for (const { node, child } of made) updateYFragment(ydoc, child, node, { mapping: new Map(), isOMark: new Map() });
}

const idOf = (node: PMNode): string | null => (typeof node.attrs["id"] === "string" ? node.attrs["id"] : null);

/** What a node says and holds, without its own or its children's ids. */
const sayingOf = (node: PMNode): string => JSON.stringify(node.toJSON(), (key, value: unknown) => (key === "id" ? undefined : value));

type Pairs = Array<[number, number]>;
/** What is left of the letters a whole page may have compared. */
type Left = { likened: number };

/**
 * Which of `next`'s nodes each of `now`'s becomes, by index, in order: Yjs can't move an element, so where nodes
 * changed places, as many as can keep their order are kept and the rest are written again.
 */
function pair(now: readonly PMNode[], next: readonly PMNode[], by: PairBy, left: Left): Map<number, number> {
  const known = by === "id" ? inOrder(sameId(now, next)) : [];
  const pairs = new Map<number, number>(known);
  const fits = (i: number, j: number) => now[i]!.type === next[j]!.type && (by === "content" || idOf(now[i]!) === null || idOf(next[j]!) === null);
  const between = (choose: (was: readonly PMNode[], will: readonly PMNode[]) => Pairs) => {
    for (const { i, j, endI, endJ } of gaps([...pairs].sort((a, b) => a[0] - b[0]), now.length, next.length)) {
      if (i === endI || j === endJ) continue;
      for (const [a, b] of choose(now.slice(i, endI), next.slice(j, endJ))) if (fits(i + a, j + b)) pairs.set(i + a, j + b);
    }
  };
  // Between nodes known to be the same, those that say the same; then those that say nearly the same, as a paragraph
  // edited since does; then by position: a paragraph rewritten in the file, or a row without ids.
  between((was, will) => sameSaying(was.map(sayingOf), will.map(sayingOf)));
  between((was, will) => nearlySame(was, will, left));
  for (let { i, j, endI, endJ } of gaps([...pairs].sort((a, b) => a[0] - b[0]), now.length, next.length)) {
    while (i < endI && j < endJ) {
      if (fits(i, j)) pairs.set(i++, j++);
      // A node that can't be paired is passed over on the longer side, where it was added or taken out.
      else if (endI - i > endJ - j) i++;
      else if (endI - i < endJ - j) j++;
      else [i, j] = [i + 1, j + 1];
    }
  }
  return pairs;
}

/** The stretches between pairs, and before the first and after the last. */
function gaps(pairs: Readonly<Pairs>, length: number, nextLength: number): Array<{ i: number; j: number; endI: number; endJ: number }> {
  let [i, j] = [0, 0];
  return [...pairs, [length, nextLength] as const].map(([endI, endJ]) => {
    const gap = { i, j, endI, endJ };
    [i, j] = [endI + 1, endJ + 1];
    return gap;
  });
}

/** Nodes with the same id, and nodes without one (a table's rows and cells) that hold a block with the same id. */
function sameId(now: readonly PMNode[], next: readonly PMNode[]): Pairs {
  const at = new Map<string, number>();
  const held = new Map<string, number>();
  next.forEach((node, j) => {
    if (idOf(node) !== null) at.set(idOf(node)!, j);
    else for (const id of idsIn(node)) held.set(id, j);
  });
  return now.flatMap((node, i): Pairs => {
    const id = idOf(node);
    const j = id !== null ? at.get(id) : idsIn(node).map((inner) => held.get(inner)).find((found) => found !== undefined);
    return j === undefined || next[j]!.type !== node.type ? [] : [[i, j]];
  });
}

function idsIn(node: PMNode): string[] {
  const ids: string[] = [];
  node.descendants((inner) => void (idOf(inner) !== null && ids.push(idOf(inner)!)));
  return ids;
}

/** The most steps a comparison of every node with every other takes; past it, equal nodes are paired as they come. */
const MAX_COMPARED = 1_000_000;
/** How often a stretch is split at what it says once. Each split can show more; a page made to can go on for thousands. */
const MAX_DEPTH = 20;

/**
 * Nodes saying the same, in order. Those that say something nothing else does are paired first, and the rest between
 * them: a divider or a heading that comes again and again goes with the blocks around it, not with the first like it.
 */
function sameSaying(now: readonly string[], next: readonly string[], depth = 0): Pairs {
  if (depth === MAX_DEPTH) return asTheyCome(now, next);
  const places = (all: readonly string[]) => {
    const at = new Map<string, number[]>();
    all.forEach((saying, i) => void (at.get(saying)?.push(i) ?? at.set(saying, [i])));
    return at;
  };
  const [was, will] = [places(now), places(next)];
  const once = inOrder([...was].flatMap(([saying, [i, more]]): Pairs => (more === undefined && will.get(saying)?.length === 1 ? [[i!, will.get(saying)![0]!]] : [])));
  if (once.length > 0) {
    return gaps(once, now.length, next.length).flatMap(({ i, j, endI, endJ }, index): Pairs => [
      ...(i === endI || j === endJ ? [] : sameSaying(now.slice(i, endI), next.slice(j, endJ), depth + 1).map(([a, b]): [number, number] => [i + a, j + b])),
      ...(index < once.length ? [once[index]!] : []),
    ]);
  }
  // From the end first: what comes again is most often a heading or a divider, and goes with what follows it.
  let [start, endI, endJ] = [0, now.length, next.length];
  while (endI > 0 && endJ > 0 && now[endI - 1] === next[endJ - 1]) [endI, endJ] = [endI - 1, endJ - 1];
  while (start < endI && start < endJ && now[start] === next[start]) start++;
  const ends: Pairs = Array.from({ length: now.length - endI }, (_, n) => [endI + n, endJ + n]);
  const starts: Pairs = Array.from({ length: start }, (_, n) => [n, n]);
  const [a, b] = [now.slice(start, endI), next.slice(start, endJ)];
  const middle = a.length * b.length > MAX_COMPARED ? asTheyCome(a, b) : best(a.length, b.length, (i, j) => (a[i] === b[j] ? 1 : 0));
  return [...starts, ...middle.map(([i, j]): [number, number] => [start + i, start + j]), ...ends];
}

/** The most letters compared one by one in a page, and how many of each node: 250 paragraphs of 300 with 250 others. */
const MAX_LIKENED = 20_000_000;
const LETTERS = 1_000;
/** How much of the longer text has to be at the start and the end of the other for two to be the same one, edited. */
const NEARLY = 0.5;

/** Nodes of a type whose texts begin and end alike. */
function nearlySame(now: readonly PMNode[], next: readonly PMNode[], left: Left): Pairs {
  const textOf = (node: PMNode) => node.textContent.slice(0, LETTERS);
  const [was, will] = [now.map(textOf), next.map(textOf)];
  const longest = (all: readonly string[]) => all.reduce((most, text) => Math.max(most, text.length), 1);
  // A pair's letters are compared up to the shorter one's length; its place in the table costs a few more.
  const cost = now.length * next.length * (Math.min(longest(was), longest(will)) + 20);
  if (cost > left.likened) return [];
  left.likened -= cost;
  return best(now.length, next.length, (i, j) => {
    if (now[i]!.type !== next[j]!.type) return 0;
    const [a, b] = [was[i]!, will[j]!];
    const [short, long] = [Math.min(a.length, b.length), Math.max(a.length, b.length)];
    if (short < NEARLY * long) return 0;
    let [start, end] = [0, 0];
    while (start < short && a[start] === b[start]) start++;
    while (end < short - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    return long > 0 && start + end >= NEARLY * long ? (start + end) / long : 0;
  });
}

/** The pairs, rising on both sides, whose worths add up to the most. A pair worth 0 is never made. */
function best(length: number, nextLength: number, worth: (i: number, j: number) => number): Pairs {
  const width = nextLength + 1;
  /** `most[i * width + j]`: the most that those from `i` and from `j` on can be worth. */
  const most = new Float64Array((length + 1) * width);
  const taken = new Uint8Array(most.length);
  for (let i = length - 1; i >= 0; i--) {
    for (let j = nextLength - 1; j >= 0; j--) {
      const at = i * width + j;
      const pass = Math.max(most[at + width]!, most[at + 1]!);
      const value = worth(i, j);
      const take = value === 0 ? 0 : value + most[at + width + 1]!;
      most[at] = Math.max(take, pass);
      if (value > 0 && take >= pass) taken[at] = 1;
    }
  }
  const pairs: Pairs = [];
  for (let [i, j] = [0, 0]; i < length && j < nextLength; ) {
    const at = i * width + j;
    if (taken[at] === 1) pairs.push([i++, j++]);
    else if (most[at + width]! >= most[at + 1]!) i++;
    else j++;
  }
  return pairs;
}

/** Equal values, the first with the first and so on, as many as keep their order. */
function asTheyCome(a: readonly string[], b: readonly string[]): Pairs {
  const at = new Map<string, number[]>();
  for (let j = b.length - 1; j >= 0; j--) void (at.get(b[j]!)?.push(j) ?? at.set(b[j]!, [j]));
  return inOrder(a.flatMap((saying, i): Pairs => {
    const j = at.get(saying)?.pop();
    return j === undefined ? [] : [[i, j]];
  }));
}

/** The most of `pairs`, which come by rising first index, whose second index rises too. */
function inOrder(pairs: Readonly<Pairs>): Pairs {
  /** `tails[n]`: the pair ending the rising run of n + 1 pairs that ends lowest. */
  const tails: number[] = [];
  const previous: number[] = [];
  pairs.forEach(([, j], index) => {
    let [low, high] = [0, tails.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[tails[middle]!]![1] < j) low = middle + 1;
      else high = middle;
    }
    previous.push(low === 0 ? -1 : tails[low - 1]!);
    tails[low] = index;
  });
  const kept: Pairs = [];
  for (let index = tails.at(-1) ?? -1; index !== -1; index = previous[index]!) kept.push(pairs[index]!);
  return kept.reverse();
}
