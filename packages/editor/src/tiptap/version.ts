import { Editor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { BlockChange, VersionDiff } from "../index.ts";
import { Attachments, NO_SOURCE, type AttachmentSource } from "./attachments.ts";
import { schemaExtensions } from "./extensions.ts";
import { BlockViews } from "./nodeviews.ts";
import { RefStore } from "./refs.ts";
import { WorkspaceRefs } from "./refviews.ts";

/**
 * An old version of a page, drawn to be read (M5 PR 4): the same blocks, images, links and names the editor draws, with
 * what changed since marked. It is bound to no Yjs document, so nothing here can reach the page.
 */
export type VersionViewOptions = { element: HTMLElement; diff: VersionDiff; refs?: RefStore; openPage?: (pageId: string) => void; attachments?: AttachmentSource };

/** What each mark says, to a screen reader and on hover; the style sheet shows it beside the block. */
export const CHANGE_LABELS: Record<BlockChange, string> = {
  changed: "Changed since",
  moved: "Moved since",
  removed: "Removed since",
  added: "Added since",
};

const versionKey = new PluginKey("version");

export function mountVersion({ element, diff, refs = new RefStore(), openPage = () => {}, attachments = NO_SOURCE }: VersionViewOptions): Editor {
  const marks = Extension.create({
    name: "version",
    addProseMirrorPlugins: () => [
      new Plugin({
        key: versionKey,
        props: {
          decorations: (state) =>
            DecorationSet.create(
              state.doc,
              diff.marks.map((m) => Decoration.node(m.from, m.to, { class: `since since-${m.change}`, title: CHANGE_LABELS[m.change], "data-since": m.change })),
            ),
        },
      }),
    ],
  });
  // Only reading: whatever the source could upload stays out of the page.
  const { upload: _upload, ...source } = attachments;
  return new Editor({
    element,
    editable: false,
    content: diff.doc.toJSON() as object,
    extensions: [...schemaExtensions(), Attachments.configure({ source, views: true }), BlockViews, WorkspaceRefs.configure({ refs, openPage }), marks],
  });
}
