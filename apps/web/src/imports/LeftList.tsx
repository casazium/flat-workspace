import type { Left } from "./client.ts";
import { leftLabel } from "./model.ts";

/** What wasn't imported or updated, and why. Several entries may name one file (cells of one table). */
export function LeftList({ left, label }: { left: readonly Left[]; label: string }) {
  if (left.length === 0) return null;
  return (
    <>
      <h3>{label}</h3>
      <ul className="import-left" aria-label={label}>
        {left.map((l, i) => (
          <li key={`${i}:${l.what}:${l.path}`}>
            {leftLabel(l.what)} <strong>{l.path}</strong>: {l.why}
          </li>
        ))}
      </ul>
    </>
  );
}
