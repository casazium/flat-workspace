import { useEffect, useRef, useState } from "react";
import type { Favorite } from "../rows/favorites.ts";
import { pageTitle } from "./tree.ts";

/**
 * The reader's favorites, at the top of the sidebar (M1b PR 1). They open with a click, like every page; Edit shows the
 * buttons that move one up or down or take it off, which work by mouse, touch and keyboard alike.
 */
export type FavoritesProps = {
  favorites: readonly Favorite[];
  selected: string | null;
  hrefOf: (id: string) => string;
  onOpen: (id: string) => void;
  onRemove: (id: string) => void;
  /** One place up (-1) or down (1). */
  onMove: (id: string, by: -1 | 1) => void;
};

export function Favorites({ favorites, selected, hrefOf, onOpen, onRemove, onMove }: FavoritesProps) {
  const [editing, setEditing] = useState(false);
  const [said, setSaid] = useState("");
  const list = useRef<HTMLUListElement>(null);
  // The button to put the keyboard back on once a change has been drawn: moving a row can take its focus away.
  const focus = useRef<{ id: string; what: "up" | "down" } | { next: number } | null>(null);
  useEffect(() => {
    const to = focus.current;
    if (to === null) return;
    focus.current = null;
    if ("id" in to) {
      const index = favorites.findIndex((f) => f.id === to.id);
      if (index !== -1) setSaid(`${pageTitle(favorites[index]!)}: ${index + 1} of ${favorites.length}`);
    }
    const rowOf = (id: string) => [...(list.current?.children ?? [])].find((li) => (li as HTMLElement).dataset["page"] === id);
    const pick = (row: Element | undefined, ...whats: string[]) => whats.map((what) => row?.querySelector<HTMLButtonElement>(`button.${what}:not(:disabled)`)).find((b) => b !== null && b !== undefined);
    const button = "next" in to ? pick(list.current?.children[Math.min(to.next, favorites.length - 1)], "off") : pick(rowOf(to.id), to.what, to.what === "up" ? "down" : "up", "off");
    button?.focus();
  }, [favorites]);
  if (favorites.length === 0) return null;
  const move = (index: number, by: -1 | 1) => {
    const { id } = favorites[index]!;
    focus.current = { id, what: by < 0 ? "up" : "down" };
    onMove(id, by);
  };
  return (
    <section className="favorites" aria-label="Favorites">
      <h2>
        Favorites
        <button type="button" className="link" aria-pressed={editing} aria-label="Edit favorites" onClick={() => setEditing(!editing)}>
          {editing ? "Done" : "Edit"}
        </button>
      </h2>
      <ul ref={list}>
        {favorites.map((f, i) => (
          <li key={f.id} data-page={f.id}>
            <span className="row">
              <a
                href={hrefOf(f.id)}
                aria-current={f.id === selected ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  onOpen(f.id);
                }}
              >
                {f.icon === null ? (
                  f.kind === "database" ? (
                    <span className="icon" aria-hidden="true">
                      ▦
                    </span>
                  ) : null
                ) : (
                  <span className="icon">{f.icon}</span>
                )}
                {pageTitle(f)}
              </a>
              {editing ? (
                <span className="edit">
                  <button type="button" className="up" aria-label={`Move ${pageTitle(f)} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                    ↑
                  </button>
                  <button type="button" className="down" aria-label={`Move ${pageTitle(f)} down`} disabled={i === favorites.length - 1} onClick={() => move(i, 1)}>
                    ↓
                  </button>
                  <button
                    type="button"
                    className="off"
                    aria-label={`Remove ${pageTitle(f)} from Favorites`}
                    onClick={() => {
                      focus.current = favorites.length === 1 ? null : { next: i };
                      setSaid(`${pageTitle(f)} removed from Favorites`);
                      onRemove(f.id);
                    }}
                  >
                    ✕
                  </button>
                </span>
              ) : null}
            </span>
          </li>
        ))}
      </ul>
      <p className="visually-hidden" role="status">
        {said}
      </p>
    </section>
  );
}
