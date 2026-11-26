import { Extension, InputRule, textblockTypeInputRule, wrappingInputRule } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";

/**
 * Markdown-style shortcuts (M1 plan, PR 5), typed at the start of a paragraph:
 *   "# ", "## ", "### "   heading 1 to 3          "- ", "* ", "+ "   bulleted list
 *   "1. "                 numbered list from 1     "[] ", "[x] "      to-do, open or done
 *   "> "                  quote                    "``` "             code block, "```ts " sets its language
 *   "---"                 divider, then a new paragraph
 * They change block types only; marks and the slash menu come with the editing interface (PR 7).
 */
export const MarkdownShortcuts = Extension.create({
  name: "markdownShortcuts",

  addInputRules() {
    const { nodes } = this.editor.schema;
    const rules: InputRule[] = [
      textblockTypeInputRule({ find: /^(#{1,3})\s$/, type: nodes["heading"]!, getAttributes: (match) => ({ level: match[1]!.length }) }),
      wrappingInputRule({ find: /^\s*([-+*])\s$/, type: nodes["bulletList"]! }),
      wrappingInputRule({
        find: /^(\d{1,9})\.\s$/,
        type: nodes["orderedList"]!,
        getAttributes: (match) => ({ start: Number(match[1]) }),
        joinPredicate: (match, node) => node.childCount + (node.attrs["start"] as number) === Number(match[1]),
      }),
      wrappingInputRule({ find: /^\[([ xX]?)\]\s$/, type: nodes["todo"]!, getAttributes: (match) => ({ checked: match[1] === "x" || match[1] === "X" }) }),
      wrappingInputRule({ find: /^\s*>\s$/, type: nodes["quote"]! }),
      textblockTypeInputRule({ find: /^```([A-Za-z0-9+#.-]{1,40})?\s$/, type: nodes["code"]!, getAttributes: (match) => ({ language: match[1] ?? null }) }),
      new InputRule({
        find: /^---$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          const block = $from.parent;
          // Only a paragraph holding nothing but the dashes becomes a divider. Depending on TipTap's mode, the typed
          // dash is already in the paragraph or not yet.
          if (block.type !== nodes["paragraph"] || $from.parentOffset !== 0 || !/^-{2,3}$/.test(block.textContent)) return null;
          const start = $from.before();
          const end = $from.after();
          state.tr.replaceWith(start, end, [nodes["divider"]!.create(), nodes["paragraph"]!.create()]);
          state.tr.setSelection(TextSelection.create(state.tr.doc, start + 2));
          return undefined;
        },
      }),
    ];
    return rules;
  },
});
