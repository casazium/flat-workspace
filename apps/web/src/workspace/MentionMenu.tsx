import { insertMention, mentionState, setMention, type MentionState } from "@workspace/editor/tiptap";
import { useEffect, useState } from "react";

type Editor = Parameters<typeof insertMention>[0];
const KIND: Record<string, string> = { user: "Person", page: "Page", date: "Date" };

/** The "@" menu's list (M1 plan, step 7b). The editor plugin holds its state and keys; this draws it and takes clicks. */
export function MentionMenu({ editor }: { editor: Editor }) {
  const [menu, setMenu] = useState<MentionState>(() => mentionState(editor.state));
  useEffect(() => {
    const update = () => setMenu(mentionState(editor.state));
    editor.on("transaction", update);
    return () => void editor.off("transaction", update);
  }, [editor]);
  if (!menu.active || menu.items.length === 0) return null;
  let at = { left: 0, bottom: 0 };
  try {
    at = editor.view.coordsAtPos(menu.from);
  } catch {
    // No layout (tests): the menu still works, placed at the corner.
  }
  return (
    <ul className="slash-menu mention-menu" style={{ top: at.bottom + 4, left: at.left }} role="listbox" aria-label="Mention">
      {menu.items.map((item, i) => (
        <li
          key={`${item.kind}:${item.targetId}`}
          role="option"
          aria-selected={i === menu.index}
          onMouseDown={(e) => e.preventDefault()}
          onMouseEnter={() => setMention(editor, { index: i })}
          onClick={() => {
            insertMention(editor, item);
            editor.view.focus();
          }}
        >
          <strong>{item.label}</strong>
          <span>{KIND[item.kind]}</span>
        </li>
      ))}
    </ul>
  );
}
