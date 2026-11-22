import { Mark, Node, type AnyExtension } from "@tiptap/core";
import type { DOMOutputSpec, MarkSpec, NodeSpec } from "@tiptap/pm/model";
import { schema } from "@workspace/editor";

/**
 * TipTap extensions generated from OUR schema (packages/editor), so TipTap is only a wrapper
 * (CLAUDE.md: "The document format is ours, not the editor's"). No StarterKit nodes are used.
 *
 * One difference is unavoidable: TipTap gives every attribute a default (null when none is set), so
 * TipTap's schema can't make attributes like image.attachmentId required. parseDoc enforces them instead,
 * and the editor only ever loads documents that passed parseDoc.
 */

type AttrSpecs = Record<string, { default?: unknown }>;

const attributes = (attrs: AttrSpecs | undefined) => () =>
  Object.fromEntries(Object.entries(attrs ?? {}).map(([name, a]) => [name, { default: a.default ?? null, rendered: false }]));

function nodeExtension(name: string, spec: NodeSpec): AnyExtension {
  const toDOM = spec.toDOM;
  return Node.create({
    name,
    topNode: name === "doc",
    ...(spec.group === undefined ? {} : { group: spec.group }),
    ...(spec.content === undefined ? {} : { content: spec.content }),
    ...(spec.marks === undefined ? {} : { marks: spec.marks }),
    inline: spec.inline === true,
    atom: spec.atom === true,
    code: spec.code === true,
    defining: spec.defining === true,
    isolating: spec.isolating === true,
    ...(spec.selectable === undefined ? {} : { selectable: spec.selectable }),
    addAttributes: attributes(spec.attrs as AttrSpecs | undefined),
    parseHTML: () => spec.parseDOM ?? [],
    ...(toDOM ? { renderHTML: ({ node }): DOMOutputSpec => toDOM(node) } : {}),
  });
}

function markExtension(name: string, spec: MarkSpec): AnyExtension {
  const toDOM = spec.toDOM;
  return Mark.create({
    name,
    ...(spec.inclusive === undefined ? {} : { inclusive: spec.inclusive }),
    addAttributes: attributes(spec.attrs as AttrSpecs | undefined),
    parseHTML: () => spec.parseDOM ?? [],
    ...(toDOM ? { renderHTML: ({ mark }): DOMOutputSpec => toDOM(mark, true) } : {}),
  });
}

/** Every node and mark in our schema, in schema order, as TipTap extensions. */
export function schemaExtensions(): AnyExtension[] {
  const extensions: AnyExtension[] = [];
  schema.spec.nodes.forEach((name, spec) => extensions.push(nodeExtension(name, spec)));
  schema.spec.marks.forEach((name, spec) => extensions.push(markExtension(name, spec)));
  return extensions;
}
