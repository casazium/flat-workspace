import { isSafeUrl } from "@workspace/editor";
import { runSlashItem, setSlash, slashState, type SlashState } from "@workspace/editor/tiptap";
import { useEffect, useState, type FormEvent } from "react";

type Editor = Parameters<typeof runSlashItem>[0];

/**
 * The slash menu's list (M1 plan, step 7). The editor plugin holds its state and handles the keys; this draws it under
 * the "/" and takes clicks. Choosing Image asks for a link: http or https, loaded with no referrer.
 */
export function SlashMenu({ editor }: { editor: Editor }) {
  const [menu, setMenu] = useState<SlashState>(() => slashState(editor.state));
  useEffect(() => {
    const update = () => setMenu(slashState(editor.state));
    editor.on("transaction", update);
    return () => void editor.off("transaction", update);
  }, [editor]);
  if (!menu.active) return null;

  const at = safeCoords(editor, menu.from);
  const style = { top: at.bottom + 4, left: at.left };
  if (menu.asking !== null) return <ImageLink editor={editor} style={style} />;
  if (menu.items.length === 0) {
    return (
      <div className="slash-menu" style={style} role="status">
        No matching blocks
      </div>
    );
  }
  return (
    <ul className="slash-menu" style={style} role="listbox" aria-label="Turn into">
      {menu.items.map((item, i) => (
        <li
          key={item.id}
          role="option"
          aria-selected={i === menu.index}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => setSlash(editor, { index: i })}
          onClick={() => {
            if (item.needsUrl === true) setSlash(editor, { ask: item.id });
            else runSlashItem(editor, item.id);
            editor.commands.focus();
          }}
        >
          <strong>{item.label}</strong>
          <span>{item.hint}</span>
        </li>
      ))}
    </ul>
  );
}

function ImageLink({ editor, style }: { editor: Editor; style: { top: number; left: number } }) {
  const [url, setUrl] = useState("");
  const [alt, setAlt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const link = url.trim();
    if (!isSafeUrl(link) || !/^https?:/i.test(link)) {
      setError("Use a link that starts with https:// or http://");
      return;
    }
    if (runSlashItem(editor, "image", { url: link, alt: alt.trim() })) editor.commands.focus();
    else setError("An image can't go here.");
  };
  const cancel = () => {
    setSlash(editor, { ask: null });
    editor.commands.focus();
  };
  return (
    <form className="slash-menu image-link" style={style} onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && cancel()}>
      <label>
        Image link
        <input autoFocus type="text" inputMode="url" autoComplete="url" spellCheck={false} placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} />
      </label>
      <label>
        Description
        <input placeholder="What the image shows" value={alt} maxLength={500} onChange={(e) => setAlt(e.target.value)} />
      </label>
      <div className="actions">
        <button type="submit">Add image</button>
        <button type="button" className="link" onClick={cancel}>
          Cancel
        </button>
      </div>
      {error === null ? null : (
        <p className="problem" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** The caret's screen position; zeros where layout isn't available (tests). */
function safeCoords(editor: Editor, pos: number): { left: number; bottom: number } {
  try {
    const { left, bottom } = editor.view.coordsAtPos(pos);
    return { left, bottom };
  } catch {
    return { left: 0, bottom: 0 };
  }
}
