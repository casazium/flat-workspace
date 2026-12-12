import { Extension } from "@tiptap/core";
import type { Fragment, Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { ReplaceAroundStep, ReplaceStep } from "@tiptap/pm/transform";
import { ySyncPluginKey } from "@tiptap/y-tiptap";

/**
 * Block ids (M1 plan, PR 5). Every block in our schema carries an `id`. The sync gate rejects a body with two blocks
 * sharing one, and splitting a block or pasting copies the id along with the other attributes, so without this,
 * pressing Enter would get the client disconnected. After each local edit that adds or reshapes blocks, this gives an
 * id to every block without one and a new id to every later copy of a duplicate. Ids also anchor import (M4) and
 * comments (M5).
 *
 * Remote changes are left alone: they passed the gate, and every client renaming them at once would only churn.
 * Typing inside a block adds no block, so it skips the scan, unless the block it types in has no id: a new page's
 * first paragraph comes from the schema, not from an edit, and comments need its id (M5 PR 1). That check looks only
 * at the blocks around each edit.
 */
export const blockIdsKey = new PluginKey("blockIds");

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A new id: "b_" and 16 random base64url characters (96 bits). */
export function newBlockId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let id = "b_";
  for (const byte of bytes) id += ALPHABET[byte & 63];
  return id;
}

const hasId = (node: PMNode) => node.type.spec.attrs !== undefined && "id" in node.type.spec.attrs;

function hasBlocks(fragment: Fragment): boolean {
  let found = false;
  fragment.descendants((node) => {
    if (!node.isInline) found = true;
    return !found;
  });
  return found;
}

/** Whether a transaction may have added a block or copied an id: a local replace whose content holds a block. */
export function mayAddBlocks(tr: Transaction): boolean {
  if (!tr.docChanged || tr.getMeta(ySyncPluginKey)?.isChangeOrigin === true) return false;
  return tr.steps.some((step) => (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) && hasBlocks(step.slice.content));
}

/** Whether a local edit lands in a block without an id: the blocks around each changed range, in the new document. */
export function editsBlockWithoutId(tr: Transaction): boolean {
  if (!tr.docChanged || tr.getMeta(ySyncPluginKey)?.isChangeOrigin === true) return false;
  const size = tr.doc.content.size;
  let found = false;
  tr.mapping.maps.forEach((map, index) => {
    map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      if (found) return;
      const later = tr.mapping.slice(index + 1);
      for (const pos of [later.map(newStart, -1), later.map(newEnd, 1)]) {
        const $pos = tr.doc.resolve(Math.min(Math.max(pos, 0), size));
        for (let depth = $pos.depth; depth > 0; depth--) {
          const node = $pos.node(depth);
          if (hasId(node) && node.attrs["id"] === null) found = true;
        }
      }
    });
  });
  return found;
}

export type BlockIdsOptions = { generate: () => string };

export const BlockIds = Extension.create<BlockIdsOptions>({
  name: "blockIds",

  addOptions() {
    return { generate: newBlockId };
  },

  addProseMirrorPlugins() {
    const { generate } = this.options;
    const editor = this.editor;
    return [
      new Plugin({
        key: blockIdsKey,
        appendTransaction(transactions, oldState, state) {
          if (!editor.isEditable || !transactions.some((tr) => mayAddBlocks(tr) || editsBlockWithoutId(tr))) return null;
          const missing: number[] = [];
          const where = new Map<string, number[]>();
          state.doc.descendants((node, pos) => {
            if (!hasId(node)) return true;
            const id = node.attrs["id"] as string | null;
            if (id === null) missing.push(pos);
            else where.set(id, [...(where.get(id) ?? []), pos]);
            return true;
          });
          const duplicated = [...where].filter(([, positions]) => positions.length > 1);
          if (missing.length === 0 && duplicated.length === 0) return null;
          // Of the blocks sharing an id, the one that had it before this edit keeps it; the copies get new ids.
          const before = new Map<string, number>();
          if (duplicated.length > 0) {
            const wanted = new Set(duplicated.map(([id]) => id));
            oldState.doc.descendants((node, pos) => {
              const id = hasId(node) ? (node.attrs["id"] as string | null) : null;
              if (id !== null && wanted.has(id) && !before.has(id)) before.set(id, pos);
              return true;
            });
          }
          const renew = [...missing];
          for (const [id, positions] of duplicated) {
            let kept: number | null = before.get(id) ?? null;
            for (const tr of transactions) {
              if (kept === null) break;
              const mapped = tr.mapping.mapResult(kept, 1);
              kept = mapped.deleted ? null : mapped.pos;
            }
            const keep = kept !== null && positions.includes(kept) ? kept : positions[0];
            for (const pos of positions) if (pos !== keep) renew.push(pos);
          }
          const tr = state.tr;
          for (const pos of renew) {
            let id: string;
            do id = generate();
            while (where.has(id));
            where.set(id, [pos]);
            tr.setNodeAttribute(pos, "id", id);
          }
          return tr.setMeta(blockIdsKey, true);
        },
      }),
    ];
  },
});
