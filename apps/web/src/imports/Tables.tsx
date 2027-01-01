import type { PreviewDatabase, StartChoices } from "./client.ts";
import { columnOptions, needsLook, sampleAs, toDecide, TYPE_LABELS } from "./model.ts";

type Change = (id: string, change: (c: StartChoices[string]) => StartChoices[string]) => void;

/**
 * The tables, those with something to decide first (docs/design/guided-import.md, part 3). The rest read clearly, so
 * they're folded away, still there to look at and change.
 */
export function Tables({ databases, choices, onChange }: { databases: readonly PreviewDatabase[]; choices: StartChoices; onChange: Change }) {
  const taken = databases.filter((d) => d.refused === null);
  const open = taken.filter(toDecide);
  const rest = taken.filter((d) => !toDecide(d));
  const list = (some: readonly PreviewDatabase[]) => some.map((d) => <DatabaseChoices key={d.id} database={d} choice={choices[d.id]} onChange={(change) => onChange(d.id, change)} />);
  if (open.length === 0) {
    return (
      <>
        <p>Nothing here needs deciding. This is how each table will read; change what you like.</p>
        {list(rest)}
      </>
    );
  }
  return (
    <>
      <p>
        {open.length === 1 ? "One table has" : `${open.length.toLocaleString("en-US")} tables have`} something to decide. Each becomes a database. A column marked “check” may read better another way.
      </p>
      {list(open)}
      {rest.length === 0 ? null : (
        <details className="import-rest">
          <summary>{rest.length === 1 ? "One more table reads clearly" : `${rest.length.toLocaleString("en-US")} more tables read clearly`}</summary>
          {list(rest)}
        </details>
      )}
    </>
  );
}

function DatabaseChoices({ database, choice, onChange }: { database: PreviewDatabase; choice: StartChoices[string] | undefined; onChange: (change: (c: StartChoices[string]) => StartChoices[string]) => void }) {
  const rows = `${database.rows.toLocaleString("en-US")} ${database.rows === 1 ? "row" : "rows"}`;
  if (database.refused !== null || choice === undefined)
    return (
      <section className="import-table refused" aria-label={database.name}>
        <h3>
          {database.name} <span className="note">({rows})</span>
        </h3>
        <p className="problem">This table won't be imported: {database.refused}.</p>
      </section>
    );
  const fixed = database.fixed === true;
  const folder = database.folder === true;
  const asPages = folder && choice.as === "pages";
  return (
    <section className="import-table" aria-label={database.name}>
      <h3>
        {database.name} <span className="note">({folder ? `a folder of ${database.rows.toLocaleString("en-US")} pages` : rows}, {database.path})</span>
      </h3>
      {folder ? (
        <fieldset className="import-as">
          <legend>Its pages share the same fields. Import it as</legend>
          {(["database", "pages"] as const).map((as) => (
            <label key={as}>
              <input type="radio" name={`as-${database.id}`} value={as} checked={(choice.as ?? "database") === as} disabled={fixed} onChange={() => onChange((c) => ({ ...c, as }))} />{" "}
              {as === "database" ? "a database: each page a row, its fields the columns" : "pages, each with its fields in a table at the top"}
            </label>
          ))}
        </fieldset>
      ) : null}
      {fixed ? <p className="note">Imported before: it stays {asPages ? "pages" : "a database"}, and the columns it had read as they did then.</p> : null}
      {database.kept === true ? <p className="note">Filled in with what was chosen the last time this export was imported. Change what you like.</p> : null}
      {asPages ? null : folder || fixed ? (
        <p className="note">Row titles: {folder ? "the pages' titles" : "as before"}.</p>
      ) : (
        <label>
          Row titles from{" "}
          <select value={choice.title === null ? "" : String(choice.title)} onChange={(e) => onChange((c) => ({ ...c, title: e.target.value === "" ? null : Number(e.target.value) }))}>
            <option value="">No column (rows have no title)</option>
            {database.columns.map((c) => (
              <option key={c.index} value={c.index}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {asPages ? null : (
        <table className="import-columns">
          <thead>
            <tr>
              <th>Column</th>
              <th>Reads as</th>
              <th>For example</th>
            </tr>
          </thead>
          <tbody>
            {database.columns.map((column) => {
              const chosen = choice.columns[column.index] ?? column.type;
              const title = !folder && choice.title === column.index;
              const written = column.written;
              return (
                <tr key={column.index} data-column={column.name}>
                  <td>
                    {column.name}
                    {written === undefined && needsLook(column) && !title && chosen === column.type ? <span className="tag">check</span> : null}
                    {column.note === undefined ? null : <span className="note"> {column.note}</span>}
                  </td>
                  <td>
                    {title ? (
                      <span className="note">Row titles</span>
                    ) : written !== undefined ? (
                      <span className="note">{TYPE_LABELS[written] ?? written} (as before)</span>
                    ) : (
                      <select aria-label={`${column.name} reads as`} value={chosen} onChange={(e) => onChange((c) => ({ ...c, columns: { ...c.columns, [column.index]: e.target.value } }))}>
                        {columnOptions(column).map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </td>
                  <td className="samples">
                    {(column.samples ?? []).map((s) => (
                      <span key={s} className="sample">
                        {s} {title || written !== undefined || chosen === column.type ? null : <>→ {sampleAs(column, chosen, s)}</>}
                      </span>
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
