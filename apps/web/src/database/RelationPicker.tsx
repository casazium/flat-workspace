import type { Property } from "@workspace/schema";
import { useEffect, useRef, useState } from "react";
import type { DatabaseWrites } from "../rows/databases.ts";
import { useComputed } from "./computed.ts";

/** Rows listed at once; a search narrows a larger database to them. */
export const PICKER_ROWS = 50;

type Props = {
  rowId: string;
  rowTitle: string;
  property: Extract<Property, { type: "relation" }>;
  writes: Pick<DatabaseWrites, "link" | "unlink">;
  /** What a person typed to open the picker, as the start of a search. */
  typed?: string | undefined;
  onClose: () => void;
  onError: (error: unknown) => void;
};

/** Folds text for matching: case and accents aside, as a person searching expects. */
const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();

/**
 * Choosing which rows a relation cell links to (M3 PR 5): the target database's rows, linked ones first, each a
 * checkbox that links or unlinks it at once. A two-way relation's other side follows on the server (decision 0047).
 */
export function RelationPicker({ rowId, rowTitle, property, writes, typed, onClose, onError }: Props) {
  const computed = useComputed();
  const [search, setSearch] = useState(typed ?? "");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  if (computed === null) return null;
  const linked = computed.links(rowId, property.id);
  const linkedIds = new Map(linked.map((l) => [l.id, l.edgeId]));
  const wanted = fold(search.trim());
  const candidates = computed.rows(property.targetDatabaseId).filter((r) => wanted === "" || fold(r.title || "Untitled").includes(wanted));
  // Linked rows first, in the order they were linked; then the rest in the database's order.
  const ordered = [...candidates.filter((r) => linkedIds.has(r.id)), ...candidates.filter((r) => !linkedIds.has(r.id))];
  const shown = ordered.slice(0, PICKER_ROWS);
  const toggle = (id: string) => {
    const edgeId = linkedIds.get(id);
    void (edgeId === undefined ? writes.link(rowId, property.id, id) : writes.unlink(edgeId)).catch(onError);
  };
  return (
    <div
      className="property-menu relation-picker"
      role="dialog"
      aria-label={`${property.name} of ${rowTitle || "Untitled"}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <label>
        Find a row
        <input ref={field} value={search} onChange={(e) => setSearch(e.target.value)} />
      </label>
      <p className="hint" aria-live="polite">
        {linked.length === 0 ? "No rows linked." : `${linked.length} linked.`}
      </p>
      {shown.length === 0 ? (
        <p className="hint">{computed.rows(property.targetDatabaseId).length === 0 ? "The other database has no rows yet." : "No rows match."}</p>
      ) : (
        <ul className="options picker-rows">
          {shown.map((r) => (
            <li key={r.id}>
              <label className="check-row">
                <input type="checkbox" checked={linkedIds.has(r.id)} onChange={() => toggle(r.id)} />
                {r.title || "Untitled"}
              </label>
            </li>
          ))}
        </ul>
      )}
      {ordered.length > shown.length ? <p className="hint">{ordered.length - shown.length} more: search to find them.</p> : null}
      <div className="actions">
        <button type="button" className="primary" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}
