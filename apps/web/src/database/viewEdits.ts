import type { View } from "@workspace/schema";
import { viewParts, withViewParts } from "@workspace/schema/view-parts";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DatabaseWrites } from "../rows/databases.ts";
import type { OnTotal, TotalKind, Totals } from "./totals.ts";
import type { OnWidth, WidthChanges, Widths } from "./widths.ts";
import { withChanges } from "./widths.ts";

/** Widths changed by keys or buttons are saved once, this long after the last. */
export const SAVE_WIDTHS_MS = 600;
/** How long a change already written is shown over what is read, at most: by then the device's database has been read again. */
export const SETTLE_MS = 2_000;

/** A change to a view not yet read back: the view as changed, which parts of it, and which change was the last. */
type Edit = { view: View; parts: readonly string[]; turn: number };
const same = (stored: View, edit: Edit) => !viewParts(stored, edit.view).some((p) => edit.parts.includes(p));

/**
 * Changes to views not yet read back from the device's database. A change shows at once, and the next builds on it: one
 * made before the last was read back would otherwise start from the old view and undo it. Only the parts changed are
 * shown over what is read, so a change of someone else's to another part shows as it arrives.
 */
export function useViewEdits(stored: readonly View[], read: unknown, writes: Pick<DatabaseWrites, "editView">, onError: (error: unknown) => void) {
  const [edits, setEdits] = useState<ReadonlyMap<string, Edit>>(new Map());
  const views = stored.map((v) => {
    const edit = edits.get(v.id);
    return edit === undefined ? v : withViewParts(v, edit.view, edit.parts);
  });
  const turn = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const all = timers.current;
    return () => all.forEach(clearTimeout);
  }, []);
  const drop = (id: string, at: number) =>
    setEdits((current) => {
      if (current.get(id)?.turn !== at) return current;
      const left = new Map(current);
      left.delete(id);
      return left;
    });
  // An edit is done with once the device's database holds it, or the view is gone.
  useEffect(() => {
    setEdits((current) => {
      const left = new Map([...current].filter(([id, edit]) => stored.some((v) => v.id === id && !same(v, edit))));
      return left.size === current.size ? current : left;
    });
    // `stored` is new on every render; what was read is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read]);
  const latest = useRef(views);
  latest.current = views;

  /** Changes a view to `next`, which starts from it as it's shown now. */
  const change = (next: View) => {
    const before = latest.current.find((v) => v.id === next.id);
    if (before === undefined) return;
    const parts = viewParts(before, next);
    if (parts.length === 0) return;
    const at = ++turn.current;
    setEdits((current) => new Map(current).set(next.id, { view: next, parts: [...new Set([...(current.get(next.id)?.parts ?? []), ...parts])], turn: at }));
    writes.editView(next.id, (v) => withViewParts(v, next, parts)).then(
      () => {
        const timer = setTimeout(() => {
          timers.current.delete(timer);
          drop(next.id, at);
        }, SETTLE_MS);
        timers.current.add(timer);
      },
      (e: unknown) => {
        // Not written: the view shows as the device holds it.
        drop(next.id, at);
        onError(e);
      },
    );
  };
  return { views, latest, change };
}

/**
 * The open view's totals (decision 0172). Someone who may edit the database chooses them for everyone; someone who may
 * not, for themselves, in that view, until they leave the page.
 */
export function useColumnTotals(view: View | undefined, editable: boolean, { latest, change }: Pick<ReturnType<typeof useViewEdits>, "latest" | "change">): { totals: Totals; onTotal: OnTotal | undefined } {
  const [mine, setMine] = useState<Readonly<Record<string, Readonly<Record<string, TotalKind | null>>>>>({});
  useEffect(() => setMine((m) => (Object.keys(m).length === 0 ? m : {})), [editable]);
  const id = view?.id;
  const held = view?.columnTotals;
  const own = id === undefined ? undefined : mine[id];
  const totals = useMemo(() => withChanges<string>(held ?? {}, own ?? {}), [held, own]);
  if (id === undefined) return { totals, onTotal: undefined };
  const onTotal: OnTotal = (column, kind) => {
    if (!editable) return setMine((m) => ({ ...m, [id]: { ...m[id], [column]: kind } }));
    const v = latest.current.find((x) => x.id === id);
    if (v !== undefined) change({ ...v, columnTotals: withChanges<string>(v.columnTotals ?? {}, { [column]: kind }) });
  };
  return { totals, onTotal };
}

/**
 * The open view's column widths (decision 0161). Someone who may edit the database changes them for everyone: a drag at
 * once, keys and buttons once they stop, and in any case when the view or the page is left. Someone who may not changes
 * them for themselves, in that view, until they leave the page.
 */
export function useColumnWidths(view: View | undefined, editable: boolean, { latest, change }: Pick<ReturnType<typeof useViewEdits>, "latest" | "change">): { widths: Widths; onWidth: OnWidth | undefined } {
  const [mine, setMine] = useState<Readonly<Record<string, WidthChanges>>>({});
  const waiting = useRef(new Map<string, WidthChanges>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const save = () => {
    clearTimeout(timer.current);
    const all = [...waiting.current];
    waiting.current.clear();
    for (const [id, changes] of all) {
      const v = latest.current.find((x) => x.id === id);
      if (v !== undefined) change({ ...v, columnWidths: withChanges(v.columnWidths ?? {}, changes) });
    }
    if (all.length > 0) setMine((m) => Object.fromEntries(Object.entries(m).filter(([id]) => !all.some(([saved]) => saved === id))));
  };
  const saving = useRef(save);
  saving.current = save;
  const id = view?.id;
  // Leaving the view, the page or the app.
  useEffect(() => {
    const leave = () => saving.current();
    // Hidden comes before a phone or a closed tab stops the page, with time left to write.
    const hidden = () => document.visibilityState === "hidden" && leave();
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hidden);
      leave();
    };
  }, [id, editable]);
  // Given leave to edit, someone sees the view as everyone does, not as they had it for themselves.
  useEffect(() => setMine((m) => (Object.keys(m).length === 0 ? m : {})), [editable]);
  if (view === undefined) return { widths: {}, onWidth: undefined };
  const onWidth: OnWidth = (column, width, now) => {
    setMine((m) => ({ ...m, [view.id]: { ...m[view.id], [column]: width } }));
    if (!editable) return;
    waiting.current.set(view.id, { ...waiting.current.get(view.id), [column]: width });
    clearTimeout(timer.current);
    if (now) saving.current();
    else timer.current = setTimeout(() => saving.current(), SAVE_WIDTHS_MS);
  };
  return { widths: withChanges(view.columnWidths ?? {}, mine[view.id] ?? {}), onWidth };
}
