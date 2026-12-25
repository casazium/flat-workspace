import type { Property } from "@workspace/schema";
import { useId } from "react";
import { cellText, TYPE_NAMES } from "../database/cells.ts";
import type { ProposedTable } from "../workspace/api.ts";

/**
 * A new database on chat's card (docs/design/chat-databases.md; decision 0158): its columns with their types, its first
 * rows as the database will show them, and how many rows it makes, which a model can say wrongly.
 */

/** The column as a property, so its values read here as they will in the database. A select's options go by name. */
const propertyFor = ({ name, type, format }: ProposedTable["columns"][number], values: readonly unknown[]): Property => {
  const base = { id: "p_shown", name, version: 0, deletedAt: null };
  if (type === "select") return { ...base, type, options: [...new Set(values.filter((v) => typeof v === "string"))].map((v) => ({ id: v, name: v })) };
  if (type === "number") return { ...base, type, format: format ?? "plain" };
  return { ...base, type };
};

const count = new Intl.NumberFormat();
const rows = (n: number) => `${count.format(n)} ${n === 1 ? "row" : "rows"}`;

/** A number of rows in a message; not one that is only a limit ("at most 100 rows"). */
const ROWS = /(?:^|[^\w.,-])(?:(up to|at most|at least|no more than|more than|fewer than|less than|over|under|max|maximum)\s+)?(\d{1,3}(?:,\d{3})+|\d{1,6})\s+rows?\b/gi;

/**
 * How many rows the person asked for, when they said one number of them and the table has another; null otherwise. Only
 * in English, and only of "rows": "10 customers" may be anything.
 */
export function wrongCount(asked: string, made: number): number | null {
  const said = [...asked.matchAll(ROWS)];
  if (said.length !== 1 || said[0]![1] !== undefined) return null;
  const wanted = Number(said[0]![2]!.replaceAll(",", ""));
  return wanted === made ? null : wanted;
}

export function NewTable({ table, wrong }: { table: ProposedTable; /** How many rows were asked for, where that isn't how many there are. */ wrong: number | null }) {
  const caption = useId();
  const properties = table.columns.map((c, i) => propertyFor(c, table.rows.map((r) => r.values[i])));
  return (
    <div className="new-table">
      {wrong === null ? null : (
        <p className="wrong-count">
          You asked for {rows(wrong)}. This has {count.format(table.count)}.
        </p>
      )}
      {/* Focusable, so it can be scrolled sideways with the keyboard. */}
      <div className="new-table-scroll" role="group" aria-labelledby={caption} tabIndex={0}>
        <table>
          <caption id={caption}>{table.count === 0 ? "No rows yet" : table.count > table.rows.length ? `${rows(table.count)}: the first ${table.rows.length} are shown` : rows(table.count)}</caption>
          <thead>
            <tr>
              <th scope="col">
                {table.titleColumn}
                <span className="type"> The row's title</span>
              </th>
              {table.columns.map((c) => (
                <th key={c.name} scope="col">
                  {c.name}
                  <span className="type"> {TYPE_NAMES[c.type]}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, r) => (
              <tr key={r}>
                <th scope="row">{row.title === "" ? "Untitled" : row.title}</th>
                {row.values.map((value, i) => (
                  <td key={i}>{cellText(properties[i]!, value, [])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
