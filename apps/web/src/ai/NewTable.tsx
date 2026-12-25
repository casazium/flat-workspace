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

/** A number of rows in a message, with the word or mark right before it and the word or two after. */
const ROWS = /(^|[a-z]+|[^a-z\s])\s*(?:\b|\()(\d{1,3}(?:,\d{3})+|\d{1,6}) +rows?\b[\s,(]*([a-z]*(?: [a-z]+)?)/gi;
/** What stands before a number that is asked for: "make 100 rows", "a table with 100 rows". Not "my 40 rows", "up to 40 rows". */
const ASKS = /^(?:|[.,;!?(]|make|makes|create|generate|add|give|me|with|want|need|include|including|have|has|exactly|and|containing|fill|insert)$/i;
/** What after it makes it a limit, or a number for each of something. */
const LIMITS = /^(?:(?:at|or|for) |(?:max|maximum|min|minimum|tops|or|per|each|every|if)\b)/i;

/**
 * How many rows the person asked for, when they plainly asked for one number of them and the table has another; null
 * otherwise. A wrong warning is worse than none, so anything less plain says nothing: a range, a limit, rows they have
 * already. Only in English, and only of "rows": "10 customers" may be anything.
 */
export function wrongCount(asked: string, made: number): number | null {
  const said = [...asked.matchAll(ROWS)];
  if (said.length !== 1) return null;
  const [, before, number, after] = said[0]! as unknown as [string, string, string, string];
  const at = said[0]!.index;
  // "between 10 and 20 rows", "10, 20 rows" and "max. 20 rows" aren't one number asked for.
  if (!ASKS.test(before) || LIMITS.test(after) || /(?:\d|\b(?:max|min))\s*$/i.test(asked.slice(Math.max(0, at - 20), at))) return null;
  const wanted = Number(number.replaceAll(",", ""));
  return wanted === made ? null : wanted;
}

type Props = { table: ProposedTable; /** How many rows were asked for, where that isn't how many there are. */ wrong: number | null; /** The id of the words that say so, for Apply to be described by. */ wrongId?: string };
export function NewTable({ table, wrong, wrongId }: Props) {
  const caption = useId();
  const properties = table.columns.map((c, i) => propertyFor(c, table.rows.map((r) => r.values[i])));
  return (
    <div className="new-table">
      {wrong === null ? null : (
        <p id={wrongId} className="wrong-count">
          You asked for {rows(wrong)}. This has {count.format(table.count)}.
        </p>
      )}
      {/* Outside what scrolls, so it is always in sight. */}
      <p id={caption} className="hint">
        {table.count === 0 ? "No rows yet" : table.count > table.rows.length ? `${rows(table.count)}: the first ${table.rows.length} are shown` : rows(table.count)}
      </p>
      {/* Focusable, so it can be scrolled with the keyboard; and not read out whole when the card arrives. */}
      <div className="new-table-scroll" role="group" aria-label="What the database will hold" aria-live="off" tabIndex={0}>
        <table aria-labelledby={caption}>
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
