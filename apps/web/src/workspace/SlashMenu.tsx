import { isSafeUrl } from "@workspace/editor";
import { pageLabel, RefStore, runSlashItem, setSlash, slashState, uploadFromSlash, type AttachmentSource, type SlashItemId, type SlashState } from "@workspace/editor/tiptap";
import { useEffect, useRef, useState, type FormEvent } from "react";

type Editor = Parameters<typeof runSlashItem>[0];

// Focus goes back to the editor synchronously: TipTap's focus() waits a frame, and keys typed in it are lost
// (decision 0005, condition 4).

/**
 * The slash menu's list (M1 plan, step 7). The editor plugin holds its state and handles the keys; this draws it under
 * the "/" and takes clicks. Choosing Image asks for a link: http or https, loaded with no referrer.
 */
export function SlashMenu({ editor, refs = new RefStore(), attachments }: { editor: Editor; refs?: RefStore; attachments?: AttachmentSource }) {
  const [menu, setMenu] = useState<SlashState>(() => slashState(editor.state));
  useEffect(() => {
    const update = () => setMenu(slashState(editor.state));
    editor.on("transaction", update);
    return () => void editor.off("transaction", update);
  }, [editor]);
  if (!menu.active) return null;

  const at = safeCoords(editor, menu.from);
  const style = { top: at.bottom + 4, left: at.left };
  if (menu.asking === "pageLink") return <PagePicker editor={editor} refs={refs} style={style} />;
  if (menu.asking === "upload") return attachments === undefined ? null : <FilePicker editor={editor} source={attachments} style={style} />;
  if (menu.asking !== null) return <LinkForm editor={editor} item={menu.asking} style={style} />;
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
            if (item.asks !== undefined) setSlash(editor, { ask: item.id });
            else runSlashItem(editor, item.id);
            editor.view.focus();
          }}
        >
          <strong>{item.label}</strong>
          <span>{item.hint}</span>
        </li>
      ))}
    </ul>
  );
}

type Style = { top: number; left: number };

const cancel = (editor: Editor) => {
  setSlash(editor, { ask: null });
  editor.view.focus();
};

/** Asks for the link of an image (with a description) or a link card. */
function LinkForm({ editor, item, style }: { editor: Editor; item: SlashItemId; style: Style }) {
  const image = item === "image";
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
    if (runSlashItem(editor, item, { url: link, alt: alt.trim() })) editor.view.focus();
    else setError(image ? "An image can't go here." : "A link card can't go here.");
  };
  return (
    <form className="slash-menu image-link" style={style} onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && cancel(editor)}>
      <label>
        {image ? "Image link" : "Link"}
        <input autoFocus type="text" inputMode="url" autoComplete="url" spellCheck={false} placeholder="https://…" value={url} onChange={(e) => setUrl(e.target.value)} />
      </label>
      {image ? (
        <label>
          Description
          <input placeholder="What the image shows" value={alt} maxLength={500} onChange={(e) => setAlt(e.target.value)} />
        </label>
      ) : null}
      <div className="actions">
        <button type="submit">{image ? "Add image" : "Add link card"}</button>
        <button type="button" className="link" onClick={() => cancel(editor)}>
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

/** Picks files to upload (M4 PR 1): they're stored one by one and appear where the menu was. */
function FilePicker({ editor, source, style }: { editor: Editor; source: AttachmentSource; style: Style }) {
  const input = useRef<HTMLInputElement>(null);
  // Open the system's picker straight away; the button is there if it was dismissed.
  useEffect(() => input.current?.click(), []);
  return (
    <div className="slash-menu file-picker" style={style} onKeyDown={(e) => e.key === "Escape" && cancel(editor)}>
      <label>
        Files to add
        <input
          ref={input}
          type="file"
          multiple
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            if (picked.length > 0 && uploadFromSlash(editor, picked, source)) editor.view.focus();
          }}
        />
      </label>
      <div className="actions">
        <button type="button" className="link" onClick={() => cancel(editor)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Picks a page of this workspace to link to, filtered by title. */
function PagePicker({ editor, refs, style }: { editor: Editor; refs: RefStore; style: Style }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const pages = refs.allPages().filter((p) => pageLabel(p).toLowerCase().includes(q)).slice(0, 8);
  const choose = (pageId: string) => {
    if (runSlashItem(editor, "pageLink", { pageId })) editor.view.focus();
  };
  return (
    <form
      className="slash-menu image-link"
      style={style}
      onSubmit={(e) => {
        e.preventDefault();
        if (pages[0] !== undefined) choose(pages[0].id);
      }}
      onKeyDown={(e) => e.key === "Escape" && cancel(editor)}
    >
      <label>
        Link to page
        <input autoFocus placeholder="Search pages" value={query} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {pages.length === 0 ? (
        <p className="empty">No pages match.</p>
      ) : (
        <ul role="listbox" aria-label="Pages">
          {pages.map((page) => (
            <li key={page.id} role="option" aria-selected={false} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(page.id)}>
              <strong>
                {page.icon === null ? "" : `${page.icon} `}
                {pageLabel(page)}
              </strong>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button type="button" className="link" onClick={() => cancel(editor)}>
          Cancel
        </button>
      </div>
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
