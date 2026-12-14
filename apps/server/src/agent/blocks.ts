import { createHash } from "node:crypto";
import { canonicalJson } from "../imports/plan.ts";

/**
 * Where an agent's change to a page's text goes (docs/design/m6-ai-mcp.md, "One layer of tools"; decision 0081): a
 * run of top-level blocks, named by id, as the agent read them. Each block read is given a short hash of its content;
 * a change names the blocks it replaces, or the block it goes after, with their hashes, and is refused if any of them
 * changed since: the page changed, and the agent reads it again. Appending at the end needs no hash.
 */
export type Place =
  /** Replaces the blocks from `from` to `to`, both included, in order; `hashes` are theirs, as read. */
  | { readonly replace: { readonly from: string; readonly to: string }; readonly hashes: readonly string[] }
  /** Goes after the block `after`; `hashes` is its hash, as read. */
  | { readonly after: string; readonly hashes: readonly string[] }
  /** Goes at the end of the page. */
  | { readonly end: true };

export type Block = { readonly type: string; readonly attrs?: Record<string, unknown>; readonly [key: string]: unknown };

/** At most this many blocks in one change, replaced or added. */
export const MAX_EDIT_BLOCKS = 2_000;

/** A block's hash as an agent sees it: 16 hex characters of SHA-256 over its canonical JSON. */
export const blockHash = (block: unknown): string => createHash("sha256").update(canonicalJson(block)).digest("hex").slice(0, 16);

const idOf = (block: Block): string | null => {
  const id = block.attrs?.["id"];
  return typeof id === "string" ? id : null;
};

export type Placed = { readonly content: Block[] } | { readonly refused: "missing" | "changed" | "too-many" };

/**
 * The page's top-level blocks with `blocks` put in `place`. "missing": a block named isn't on the page (or `to` comes
 * before `from`); "changed": one named reads differently from its hash.
 */
export function place(content: readonly Block[], where: Place, blocks: readonly Block[]): Placed {
  if (blocks.length > MAX_EDIT_BLOCKS) return { refused: "too-many" };
  if ("end" in where) {
    // A page that is one empty paragraph is a page with nothing on it yet: what the agent writes takes its place.
    const empty = content.length === 1 && content[0]!.type === "paragraph" && !("content" in content[0]!);
    return { content: [...(empty ? [] : content), ...blocks] };
  }
  const index = (id: string) => content.findIndex((b) => idOf(b) === id);
  const [first, last] = "after" in where ? [index(where.after), index(where.after)] : [index(where.replace.from), index(where.replace.to)];
  if (first < 0 || last < first) return { refused: "missing" };
  if (last - first + 1 > MAX_EDIT_BLOCKS) return { refused: "too-many" };
  const named = content.slice(first, last + 1);
  if (named.length !== where.hashes.length || named.some((b, i) => blockHash(b) !== where.hashes[i])) return { refused: "changed" };
  return "after" in where ? { content: [...content.slice(0, last + 1), ...blocks, ...content.slice(last + 1)] } : { content: [...content.slice(0, first), ...blocks, ...content.slice(last + 1)] };
}
