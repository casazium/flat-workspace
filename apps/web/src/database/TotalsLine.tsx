import { TITLE_REF, type Property } from "@workspace/schema";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DatabaseRow } from "../rows/databases.ts";
import { Menu } from "../ui/Menu.tsx";
import type { Computed } from "./computed.ts";
import { figureOf, rowCount, totalOf, TOTALS, totalsFor, type OnTotal, type TotalKind, type Totals } from "./totals.ts";

export type TotalsLineProps = {
  /** The rows as drawn, and how many the database has. */
  rows: readonly DatabaseRow[];
  all: number;
  /** A filter hides some rows. */
  filtered: boolean;
  totals: Totals;
  onTotal: OnTotal;
  /** The properties shown, and which of them are drawn. */
  properties: readonly Property[];
  drawn: { start: number; end: number };
  /** Those whose values line up on the right. */
  right: ReadonlySet<string>;
  computed: Computed | null;
  titleWidth: number;
  widths: readonly number[];
  /** Where each column starts, and after the last, where they end. */
  edges: readonly number[];
  width: number;
  height: number;
};

/** The same list as last time while it holds the same things: a press on the table makes a new one of the same rows. */
function useSame<T>(list: readonly T[]): readonly T[] {
  const kept = useRef(list);
  if (kept.current !== list && (kept.current.length !== list.length || kept.current.some((x, i) => x !== list[i]))) kept.current = list;
  return kept.current;
}

/**
 * `value` once what was drawn with it is on the screen; null before the first. React's own deferred value is worked out
 * before the browser has painted, so the rows would wait for it.
 */
function useAfterPaint<T>(value: T): T | null {
  const [painted, setPainted] = useState<T | null>(null);
  useEffect(() => {
    let after: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => (after = setTimeout(() => setPainted(value))));
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(after);
    };
  }, [value]);
  return painted;
}

type Work = Pick<TotalsLineProps, "all" | "filtered" | "computed"> & { rows: readonly DatabaseRow[]; wanted: ReadonlyArray<readonly [Property, TotalKind]> };
type Figure = { kind: TotalKind; text: string };

/**
 * The line at the foot of a table with its columns' totals (decision 0172). The figures are worked out after the rows are
 * drawn, so a filter shows its rows as soon as it did before, and only when the rows or the choices change.
 */
export function TotalsLine({ rows: shown, all, filtered, totals, onTotal, properties, drawn, right, computed, titleWidth, widths, edges, width, height }: TotalsLineProps) {
  const rows = useSame(shown);
  const columns = useSame(properties);
  const work = useMemo<Work>(() => ({ rows, all, filtered, computed, wanted: columns.flatMap((p) => (totalOf(totals, p) === null ? [] : [[p, totalOf(totals, p)!] as const])) }), [rows, all, filtered, columns, totals, computed]);
  const now = useAfterPaint(work);
  const figures = useMemo(() => new Map<string, Figure>(now === null ? [] : now.wanted.map(([p, kind]) => [p.id, { kind, text: figureOf(kind, p, now.rows, now.computed) }])), [now]);

  // Taken away with the last total, or by someone else, it leaves the keyboard with the table.
  const line = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = line.current!;
    return () => {
      if (el.contains(document.activeElement)) el.closest<HTMLElement>('[role="grid"]')?.focus({ preventScroll: true });
    };
  }, []);

  const place = (column: Property | typeof TITLE_REF) => {
    const [id, name] = column === TITLE_REF ? [TITLE_REF, "Name"] : [column.id, column.name];
    const kind = totalOf(totals, column);
    const figure = figures.get(id);
    // One just chosen, whose figure is still to come, has its name alone, never the figure of the last.
    // How many rows is of the same moment as the figures: beside a sum still to come, it would say the old one is its own.
    const { rows: counted, ...of } = now ?? work;
    const text = column === TITLE_REF ? (kind !== null || of.filtered ? rowCount(counted.length, of.all, of.filtered) : null) : kind === null ? null : figure?.kind === kind ? figure.text : "";
    const said = kind === null || kind === "rows" ? "" : TOTALS[kind];
    const whole = text === null ? null : `${said} ${text}`.trim();
    const label = whole === null ? `Add a total to ${name}` : column === TITLE_REF ? whole : `${said} of ${name}, ${text}`;
    const group = whole ?? "Total";
    return (
      <Menu
        className={whole === null ? "total none" : "total"}
        label={label}
        items={[{ label: "None", group, checked: kind === null, onSelect: () => onTotal(id, null) }, ...totalsFor(column).map((k) => ({ label: TOTALS[k], group, checked: k === kind, onSelect: () => onTotal(id, k) }))]}
      >
        {whole === null ? (
          "Add total"
        ) : (
          <>
            {said === "" ? null : <span className="total-name">{said} </span>}
            {text}
          </>
        )}
      </Menu>
    );
  };
  return (
    <div ref={line} className="grid-totals" role="row" aria-rowindex={shown.length + 2} style={{ width, height, lineHeight: `${height - 2}px` }}>
      <div className="cell title-cell" role="gridcell" aria-colindex={1} data-total={TITLE_REF} style={{ width: titleWidth }}>
        {place(TITLE_REF)}
      </div>
      <div className="spacer" style={{ width: edges[drawn.start] }} />
      {properties.slice(drawn.start, drawn.end).map((p, i) => (
        <div key={p.id} className={right.has(p.id) ? "cell right" : "cell"} role="gridcell" aria-colindex={drawn.start + i + 2} data-total={p.id} style={{ width: widths[drawn.start + i] }}>
          {place(p)}
        </div>
      ))}
    </div>
  );
}
