import { growTable, runTableAction, tableActions, tableAtCursor, type TableAction, type TableLine } from "@workspace/editor/tiptap";
import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../ui/Icon.tsx";
import { Menu } from "../ui/Menu.tsx";

type Editor = Parameters<typeof growTable>[0];
type Box = { left: number; top: number; width: number; height: number };
/** What is shown: the table's edges, and the cursor's row and column if it is in one, all from the pane's corner. */
type Shown = { tablePos: number; table: Box; /** Where its right edge has the button to add a column; null while that is out of sight. */ end: number | null; line: { row: number; column: number; top: number; left: number | null; /** What each menu lists. */ can: Record<TableLine, TableAction[]> } | null };

const ICONS: Record<string, IconName> = { "row-before": "up", "row-after": "down", "row-back": "up", "row-forward": "down", "column-before": "back", "column-after": "move", "column-back": "back", "column-forward": "move" };

/** The keyboard goes back to the page, and the whole of the cursor's cell into sight: the caret alone can leave its edge out. */
function backToCell(editor: Editor): void {
  editor.view.focus();
  const at = tableAtCursor(editor.state);
  const cell = at === null ? null : editor.view.nodeDOM(at.cellPos);
  if (cell instanceof HTMLElement) cell.scrollIntoView({ block: "nearest", inline: "nearest" });
}

/**
 * The buttons at a page table's edges (decision 0205): one for the row and one for the column the cursor is in, each with
 * a menu, and one at the right and bottom to add a column or row, also while the mouse is over the table. They're drawn
 * beside the editor, not in it, and follow the table as the page changes.
 */
export function TableControls({ editor }: { editor: Editor }) {
  const root = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    const page = editor.view.dom;
    const pane = root.current!.parentElement!;
    let active = editor.view.hasFocus();
    let over: Element | null = null;
    /** Whether the last thing done was a press neither in the page nor on these buttons. */
    let away = false;
    const last = { now: "null" };

    const ours = (target: EventTarget | null) => target instanceof Element && (root.current?.contains(target) === true || target.closest(".menu") !== null);
    const measure = () => {
      const next = look();
      // Most changes are typing, which moves nothing.
      const now = JSON.stringify(next);
      if (now === last.now) return;
      last.now = now;
      setShown(next);
    };
    const look = (): Shown | null => {
      if (editor.isDestroyed || !editor.isEditable) return null;
      if (over !== null && !page.contains(over)) over = null;
      const at = active ? tableAtCursor(editor.state) : null;
      const cell = at === null ? null : editor.view.nodeDOM(at.cellPos);
      const mine = cell instanceof HTMLElement ? cell.closest("table") : null;
      const table = over ?? mine;
      if (table === null) return null;
      const from = pane.getBoundingClientRect();
      const box = (el: Element): Box => {
        const { left, top, width, height } = el.getBoundingClientRect();
        return { left: left - from.left, top: top - from.top, width, height };
      };
      const edges = box(table);
      // In a toggle that was closed.
      if (edges.width === 0 && page.getBoundingClientRect().width > 0) return null;
      let end: number | null = edges.left + edges.width;
      // On a phone a wide table scrolls under the page's edges: the buttons stay within them, a finger's room from the screen's.
      const seen = getComputedStyle(page).overflowX === "auto" ? box(page) : null;
      if (seen !== null) {
        const right = seen.left + seen.width;
        end = end > right + 2 ? null : Math.min(end, right - 28);
        const left = Math.max(edges.left, seen.left + 12);
        edges.width = Math.max(0, Math.min(edges.left + edges.width, right) - left);
        edges.left = left;
      }
      let line: Shown["line"] = null;
      if (at !== null && cell instanceof HTMLElement && mine === table) {
        const spot = box(cell);
        // By the first lines of a tall row, where its button is most likely in sight.
        const middle = spot.left + spot.width / 2;
        line = { row: at.row, column: at.column, top: spot.top + Math.min(spot.height / 2, 24), left: middle < edges.left || middle > edges.left + edges.width ? null : middle, can: { row: tableActions(editor.state, "row"), column: tableActions(editor.state, "column") } };
      }
      return { tablePos: editor.view.posAtDOM(table, 0) - 1, table: edges, end, line };
    };

    const onFocus = (e: FocusEvent) => {
      if (page.contains(e.target as Node)) active = true;
      else if (!ours(e.target)) active = false;
      measure();
    };
    const onPress = (e: PointerEvent) => {
      const inPage = page.contains(e.target as Node);
      away = !inPage && !ours(e.target);
      if (inPage) active = true;
      else if (away) {
        over = null;
        // A toolbar or the slash menu leaves the page the keyboard, and then the buttons stay (`onBlur` tells).
        if (!editor.view.hasFocus()) active = false;
      }
      measure();
    };
    const onBlur = () => {
      if (!away) return;
      active = false;
      measure();
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || ours(e.target)) return;
      const table = e.target instanceof Element && page.contains(e.target) ? e.target.closest("table") : null;
      if (table === over) return;
      // On the way to a button, which is a little off the table.
      if (table === null && over !== null) {
        const { left, right, top, bottom } = over.getBoundingClientRect();
        if (e.clientX >= left - 6 && e.clientX <= right + 6 && e.clientY >= top - 6 && e.clientY <= bottom + 6) return;
      }
      over = table;
      measure();
    };
    const onChange = ({ transaction }: { transaction: { docChanged: boolean; selectionSet: boolean } }) => {
      // Losing the keyboard is one too, with neither.
      if (transaction.docChanged || transaction.selectionSet) away = false;
      measure();
    };
    editor.on("transaction", onChange);
    // Told of a change between editing and only reading.
    editor.on("update", measure);
    document.addEventListener("focusin", onFocus);
    page.addEventListener("focusout", onBlur);
    document.addEventListener("pointerdown", onPress, true);
    document.addEventListener("pointermove", onMove);
    window.addEventListener("resize", measure);
    page.addEventListener("scroll", measure);
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    sizes?.observe(page);
    sizes?.observe(pane);
    measure();
    return () => {
      editor.off("transaction", onChange);
      editor.off("update", measure);
      document.removeEventListener("focusin", onFocus);
      page.removeEventListener("focusout", onBlur);
      document.removeEventListener("pointerdown", onPress, true);
      document.removeEventListener("pointermove", onMove);
      window.removeEventListener("resize", measure);
      page.removeEventListener("scroll", measure);
      sizes?.disconnect();
    };
  }, [editor]);

  const menu = (line: TableLine, number: number, can: TableAction[], style: { left: number; top: number }) => (
    <div className="table-place" style={{ position: "absolute", ...style }}>
      <Menu
        className={`table-button ${line}`}
        label={`${line === "row" ? "Row" : "Column"} ${number + 1}`}
        items={can.map(({ id, label }) => ({
          label,
          ...(ICONS[id] === undefined ? {} : { icon: ICONS[id] }),
          ...(id.endsWith("-back") || id.endsWith("-header") || id.endsWith("-delete") ? { apart: true } : {}),
          ...(id.endsWith("-delete") ? { icon: "trash" as const, risky: true } : {}),
          onSelect: () => {
            runTableAction(editor, id);
            backToCell(editor);
          },
        }))}
      >
        <span className="knob">
          <Icon name={line === "row" ? "grip" : "more"} />
        </span>
      </Menu>
    </div>
  );
  const add = (line: TableLine, tablePos: number, style: Partial<Box>) => (
    <button
      type="button"
      className={`table-button add-${line}`}
      aria-label={`Add a ${line}`}
      style={style}
      // The page keeps the keyboard, and a phone its own on screen.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        growTable(editor, tablePos, line);
        backToCell(editor);
      }}
    >
      <span className="knob">
        <Icon name="plus" />
      </span>
    </button>
  );

  return (
    <div ref={root} className="table-controls">
      {shown === null ? null : (
        <>
          {shown.line === null ? null : (
            <>
              {menu("row", shown.line.row, shown.line.can.row, { left: shown.table.left, top: shown.line.top })}
              {shown.line.left === null ? null : menu("column", shown.line.column, shown.line.can.column, { left: shown.line.left, top: shown.table.top })}
            </>
          )}
          {shown.end === null ? null : add("column", shown.tablePos, { left: shown.end, top: shown.table.top, height: shown.table.height })}
          {add("row", shown.tablePos, { left: shown.table.left, top: shown.table.top + shown.table.height, width: shown.table.width })}
        </>
      )}
    </div>
  );
}
