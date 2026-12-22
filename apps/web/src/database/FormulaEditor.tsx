import { checkArity, displayText, LANGUAGE_VERSION, parseFormula, toDisplay, toStored, type SegmentDiagnostic } from "@workspace/formula";
import type { Property } from "@workspace/schema";
import { formulaReferences } from "@workspace/schema/title";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DatabaseData, DatabaseWrites, FormulaConflict } from "../rows/databases.ts";
import type { Person } from "./cells.ts";
import { computeDatabase } from "./computed.ts";
import { messageOf } from "./diagnostics.ts";

/** Rows whose result the editor previews as a formula is typed. */
export const PREVIEW_ROWS = 3;

type Props = {
  data: DatabaseData;
  property: Extract<Property, { type: "formula" }>;
  people: readonly Person[];
  writes: Pick<DatabaseWrites, "setFormula" | "dismissConflict">;
  onClose: () => void;
  onError: (error: unknown) => void;
};

/** A diagnostic as the editor shows it: its words, where it is in the text, and its fixes as text edits. */
export type Shown = { severity: "error" | "warning"; message: string; start: number; end: number; fixes: Array<Array<{ start: number; end: number; text: string }>> };

/**
 * What `text` would store, with every problem in words (M3 PR 5b). The text is one segment, so a diagnostic's
 * offsets are offsets in it. Names resolve among this database's properties and its rows' names, as on the server.
 */
export function checkFormula(text: string, references: ReturnType<typeof formulaReferences>, previous: string, nameOf: (id: string) => string): { source: string | null; shown: Shown[] } {
  const stored = toStored([{ t: "text", text }], references, previous);
  const show = (severity: Shown["severity"]) => (d: SegmentDiagnostic) => ({
    severity,
    message: messageOf(d.code, d.params, nameOf),
    start: d.start.offset,
    end: d.end.offset,
    fixes: (d.fixes ?? []).map((f) => f.edits.map((e) => ({ start: e.start.offset, end: e.end.offset, text: e.text }))),
  });
  const warnings = stored.warnings.map(show("warning"));
  if (!stored.ok) return { source: null, shown: [...stored.errors.map(show("error")), ...warnings] };
  // Functions and their arguments: checked on the typed text, so each problem points at what was typed. The text
  // parsed, since toStored parsed it.
  const parsed = parseFormula(text);
  const calls = parsed.ok ? checkArity(parsed.tree, LANGUAGE_VERSION) : [];
  const at = (d: { code: Parameters<typeof messageOf>[0]; params?: Readonly<Record<string, string | number>>; span: { start: number; end: number } }) => ({
    severity: "error" as const,
    message: messageOf(d.code, d.params, nameOf),
    start: d.span.start,
    end: d.span.end,
    fixes: [],
  });
  if (calls.length > 0) return { source: null, shown: [...calls.map(at), ...warnings] };
  // The server checks the stored form with validateStored: references, separators and these same calls. toStored
  // already gives a form that passes the first two (packages/formula's corpus test checks they agree).
  return { source: stored.source, shown: warnings };
}

/** Applies one fix's edits to `text`, last first, so earlier offsets stay right. */
export const applyFix = (text: string, edits: Shown["fixes"][number]): string =>
  [...edits].sort((a, b) => b.start - a.start).reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);

/**
 * A formula's editor (M3 PR 5b): its source as a person reads it, with names in brackets; what is wrong with it as they
 * type, with fixes; and a preview of the first rows' results. Saving stores ids rather than names, so a later rename
 * doesn't break it. An edit made while someone else's reached the server is kept for its author as a conflict, which
 * this editor shows, to use or dismiss.
 */
export function FormulaEditor({ data, property, people, writes, onClose, onError }: Props) {
  const definition = data.definitions.find((d) => d.propertyId === property.id);
  const references = useMemo(() => formulaReferences(data.id, data.properties.map((p) => p.property)), [data.id, data.properties]);
  const nameOf = (id: string) => references.find((r) => r.id === id)?.name ?? id;
  const asText = (source: string) => displayText(toDisplay(source, references), references);
  const [text, setText] = useState(() => (definition === undefined ? "" : asText(definition.source)));
  /** The revision this editor builds on: the one it opened with, or someone else's it loaded. */
  const [seenRev, setSeenRev] = useState(() => definition?.rev ?? 0);
  const [using, setUsing] = useState<string[]>([]);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  // A newer revision while the editor is open is someone else's (it closes on saving): shown, never loaded over the draft.
  const theirs = definition !== undefined && definition.rev !== seenRev;

  const previous = definition?.source ?? "";
  const check = checkFormula(text, references, previous, nameOf);
  const conflicts = data.conflicts.filter((c) => c.propertyId === property.id);
  const preview = useMemo(() => {
    if (check.source === null || definition === undefined) return null;
    const draft = { ...definition, source: check.source, languageVersion: LANGUAGE_VERSION };
    const computed = computeDatabase({ ...data, definitions: data.definitions.map((d) => (d.propertyId === property.id ? draft : d)) }, people);
    return data.rows.slice(0, PREVIEW_ROWS).map((r) => ({ id: r.id, title: r.title || "Untitled", text: computed.text(r.id, property) }));
  }, [check.source, data, definition, people, property]);

  if (definition === undefined) {
    return (
      <Panel name={property.name} onClose={onClose}>
        <p className="hint">This formula hasn't reached this device yet. It can be changed once it does.</p>
      </Panel>
    );
  }
  if (definition.languageVersion > LANGUAGE_VERSION) {
    return (
      <Panel name={property.name} onClose={onClose}>
        <p className="hint">{messageOf("language-version")}</p>
      </Panel>
    );
  }
  const save = () => {
    if (check.source === null) return;
    const source = check.source;
    const dismissed = using;
    void writes
      .setFormula(property.id, source, LANGUAGE_VERSION, seenRev)
      .then(async () => {
        for (const id of dismissed) await writes.dismissConflict(id);
        setUsing([]);
        onClose();
      })
      .catch(onError);
  };
  const useMine = (c: FormulaConflict) => {
    setText(asText(c.source));
    setUsing((u) => [...u, c.id]);
  };
  return (
    <Panel name={property.name} onClose={onClose}>
      <label>
        Formula
        <textarea
          ref={field}
          className="formula-source"
          value={text}
          rows={4}
          spellCheck={false}
          aria-invalid={check.source === null}
          aria-describedby="formula-problems"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
          }}
        />
      </label>
      <p className="hint">Refer to properties by name in brackets, such as [Price] * [Quantity], and to each row's name as [Name].</p>
      <ul id="formula-problems" className="formula-problems" aria-label="Problems" aria-live="polite">
        {check.shown.map((d, i) => (
          <li key={i} className={d.severity}>
            {d.severity === "error" ? "Error" : "Warning"}
            {d.end > d.start ? <code>{text.slice(d.start, d.end)}</code> : null}: {d.message}
            {d.fixes.map((f, j) => (
              <button key={j} type="button" className="link" onClick={() => setText(applyFix(text, f))}>
                Fix
              </button>
            ))}
          </li>
        ))}
      </ul>
      {preview === null || preview.length === 0 ? null : (
        <section aria-label="Preview" className="formula-preview">
          <dl>
            {preview.map((r) => (
              <div key={r.id}>
                <dt>{r.title}</dt>
                <dd>{r.text}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {theirs ? (
        <p className="notice" role="status">
          Someone else changed this formula while you were editing. Saving now keeps theirs and sets yours aside.{" "}
          <button
            type="button"
            className="link"
            onClick={() => {
              setText(asText(definition.source));
              setSeenRev(definition.rev);
            }}
          >
            Load theirs
          </button>
        </p>
      ) : null}
      {conflicts.length === 0 ? null : (
        <section aria-label="Edits that didn't save" className="formula-conflicts">
          {conflicts.map((c) => (
            <div key={c.id} className="conflict">
              <p>Your edit didn't save: someone else changed this formula first.</p>
              <code>{asText(c.source) || "(empty)"}</code>
              <div className="actions">
                <button type="button" className="link" disabled={using.includes(c.id)} onClick={() => useMine(c)}>
                  Use mine
                </button>
                <button type="button" className="link" onClick={() => void writes.dismissConflict(c.id).catch(onError)}>
                  Dismiss
                </button>
              </div>
            </div>
          ))}
        </section>
      )}
      <div className="actions">
        <button type="button" className="primary" disabled={check.source === null} onClick={save}>
          Save formula
        </button>
        <button type="button" className="link" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Panel>
  );
}

function Panel({ name, onClose, children }: { name: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div
      className="property-menu formula-editor"
      role="dialog"
      aria-label={`Formula ${name}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      {children}
    </div>
  );
}
