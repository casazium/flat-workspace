import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CommentsPanelProps } from "./CommentsPanel.tsx";

type Editor = NonNullable<CommentsPanelProps["editor"]>;

/** Puts what was typed at the start of the page, a paragraph for each line, with the caret after it. */
export function typeAtStart(editor: Editor, text: string): void {
  const { doc, schema, tr } = editor.state;
  const lines = text.split("\n").map((line) => schema.nodes["paragraph"]!.create(null, line === "" ? null : schema.text(line)));
  const empty = doc.childCount === 1 && doc.firstChild!.type.name === "paragraph" && doc.firstChild!.content.size === 0;
  // The empty line of a new page is the one being written; a page with something on it keeps all of it, below.
  editor.view.dispatch(empty ? tr.replaceWith(0, doc.content.size, lines) : tr.insert(0, lines));
  editor.commands.setTextSelection(lines.reduce((size, line) => size + line.nodeSize, 0) - 1);
}

export type EarlyTextProps = {
  /** The page's editor, once it has opened. */
  editor: Editor | null;
  /** What was typed on this page before it was left. */
  start: string;
  /** Takes the keyboard as it appears. */
  focus: boolean;
  /** Told of each change, to keep the words while another page is open; "" once they're in the page. */
  onKeep: (text: string) => void;
  /** The words are in the page: `keyboard` if the keyboard was here, and goes on to it. */
  onDone: (keyboard: boolean) => void;
};

/**
 * Where a page's text is typed until the page has opened, which for a new one waits for the server (decision 0124): what
 * a person types straight after its name isn't lost. It goes into the page as the page opens.
 */
export function EarlyText({ editor, start, focus, onKeep, onDone }: EarlyTextProps) {
  const [text, setText] = useState(start);
  // A word still being composed (Japanese, Chinese, Korean) is finished here first.
  const [composing, setComposing] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (focus) field.current?.focus({ preventScroll: true });
  }, []);
  // Before the next letter, which would be typed in a field about to go.
  useLayoutEffect(() => {
    if (editor === null || composing || !editor.isEditable) return;
    const at = document.activeElement;
    const keyboard = at === field.current || at === null || at === document.body;
    if (text !== "") typeAtStart(editor, text);
    onKeep("");
    onDone(keyboard);
  }, [editor, composing]);
  useEffect(() => {
    if (text === "") return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", ask);
    return () => removeEventListener("beforeunload", ask);
  }, [text === ""]);
  return (
    <textarea
      ref={field}
      className="early-text"
      aria-label="Page text"
      rows={2}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onKeep(e.target.value);
      }}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
    />
  );
}
