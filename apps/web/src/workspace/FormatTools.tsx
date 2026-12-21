import { FORMATS, hasMark, linkOf, openLink, removeLink, runSlashItem, setLink, toggleFormat } from "@workspace/editor/tiptap";
import { useEffect, useState, type FormEvent, type ReactElement } from "react";

type Editor = Parameters<typeof runSlashItem>[0];

/** How each mark's button shows what it does. */
const LOOK: Record<(typeof FORMATS)[number]["mark"], ReactElement> = {
  bold: <strong>B</strong>,
  italic: <em>I</em>,
  underline: <u>U</u>,
  strike: <s>S</s>,
  inlineCode: <code>{"</>"}</code>,
};
const mac = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
/** "Mod-Shift-X" as the reader's keyboard says it. */
export const keysFor = (keys: string, onMac = mac): string => (onMac ? keys.replace("Mod-", "⌘").replace("Shift-", "⇧") : keys.replace("Mod-", "Ctrl+").replace("Shift-", "Shift+"));

export type FormatToolsProps = {
  editor: Editor;
  /** Told when the link's address is being typed, while the rest of the toolbar steps aside. */
  onLinking: (linking: boolean) => void;
  /** Opens a link in a new tab; replaced in tests. */
  open?: (href: string) => void;
};

/**
 * The selection toolbar's formatting (decision 0125): bold, italic, underline, strikethrough, code and a link. A press
 * keeps the selection in the page, so several can be pressed in a row.
 */
export function FormatTools({ editor, onLinking, open = openLink }: FormatToolsProps) {
  const [link, setLinkForm] = useState<{ typed: string; wrong: boolean } | null>(null);
  const linked = linkOf(editor.state);
  // Gone with the toolbar, the form is gone too: the toolbar's other buttons come back next time.
  useEffect(() => () => onLinking(false), []);
  const linking = (on: { typed: string; wrong: boolean } | null) => {
    setLinkForm(on);
    onLinking(on !== null);
  };
  const back = () => {
    linking(null);
    editor.view.focus();
  };
  if (link !== null) {
    const apply = (e: FormEvent) => {
      e.preventDefault();
      const tr = setLink(editor.state, link.typed);
      if (tr === null) return setLinkForm({ ...link, wrong: true });
      editor.view.dispatch(tr);
      back();
    };
    return (
      <form className="link-form" onSubmit={apply}>
        <input
          autoFocus
          type="text"
          inputMode="url"
          aria-label="Link address"
          placeholder="Paste or type a link"
          value={link.typed}
          aria-invalid={link.wrong}
          aria-describedby={link.wrong ? "link-wrong" : undefined}
          onChange={(e) => setLinkForm({ typed: e.target.value, wrong: false })}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            // Only the form: the toolbar's own Escape would leave the toolbar too.
            e.stopPropagation();
            back();
          }}
        />
        <button type="submit">{linked === null ? "Add link" : "Save"}</button>
        {linked === null ? null : (
          <>
            <button type="button" onClick={() => open(linked)}>
              Open
            </button>
            <button
              type="button"
              onClick={() => {
                editor.view.dispatch(removeLink(editor.state));
                back();
              }}
            >
              Remove
            </button>
          </>
        )}
        {link.wrong ? (
          <p id="link-wrong" className="link-wrong" role="alert">
            That isn't a web or email address.
          </p>
        ) : null}
      </form>
    );
  }
  return (
    <>
      {FORMATS.map((f) => {
        const on = hasMark(editor.state, f.mark);
        return (
          <button
            key={f.mark}
            type="button"
            className="format"
            aria-label={f.label}
            aria-pressed={on}
            aria-keyshortcuts={f.keys.replace("Mod-", "Control+").replace("Shift-", "Shift+")}
            title={`${f.label} (${keysFor(f.keys)})`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const tr = toggleFormat(editor.state, f.mark);
              if (tr !== null) editor.view.dispatch(tr);
            }}
          >
            {LOOK[f.mark]}
          </button>
        );
      })}
      <button type="button" className="format" aria-pressed={linked !== null} onMouseDown={(e) => e.preventDefault()} onClick={() => linking({ typed: linked ?? "", wrong: false })}>
        Link
      </button>
      <span className="toolbar-gap" aria-hidden="true" />
    </>
  );
}
