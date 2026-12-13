import { matchAll, parseQuery, type Range, type Term } from "@workspace/search";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError, type SearchAnswer, type SearchResult, type SearchSegment } from "./api.ts";

/**
 * Search (M1b PR 2; docs/design/m1b-workspace.md, "Search: what a person sees"; decision 0073). Titles answer at once
 * from the device, so they work offline too; the server's answer, by every word on the pages, arrives a moment later
 * under them. Titles never move when it comes, and a page listed among them isn't listed again.
 */

/** A page the device holds, as search lists it. `where`: the database a row belongs to. */
export type Titled = { id: string; title: string; icon: string | null; kind?: "database" | "row"; where?: string };

export type SearchDialogProps = {
  /** Every live page and row this device holds in the workspace. */
  titles: readonly Titled[];
  /** The pages opened last, newest first, shown before anything is typed. */
  recent: readonly string[];
  /** Offline: only titles are searched. */
  offline: boolean;
  search: (query: string, signal: AbortSignal) => Promise<SearchAnswer>;
  /** A mention's name as the device knows it: a person's or a page's; null when it doesn't. */
  nameOf: (kind: string, id: string) => string | null;
  onOpen: (pageId: string, blockId: string | null) => void;
  onClose: () => void;
};

/** How long typing must pause before the server is asked. */
export const WAIT_MS = 150;
/** Titles listed at most. */
export const MAX_TITLES = 20;

type Server =
  | { readonly state: "idle" }
  | { readonly state: "waiting"; readonly key: string }
  | { readonly state: "answered"; readonly key: string; readonly answer: SearchAnswer }
  | { readonly state: "failed"; readonly key: string; readonly offline: boolean };

type Option = { key: string; pageId: string; blockId: string | null; label: string };

const titleOf = (title: string) => title.trim() || "Untitled";

/** Text with its matched stretches marked. */
function Marked({ text, marks }: { text: string; marks: readonly Range[] }): ReactNode {
  const out: ReactNode[] = [];
  let at = 0;
  for (const [s, e] of marks) {
    if (s > at) out.push(text.slice(at, s));
    out.push(<mark key={s}>{text.slice(s, e)}</mark>);
    at = e;
  }
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/** Title matches first where the title starts with the first word, then shorter titles, then in title order. */
function rankTitles(titles: readonly Titled[], terms: readonly Term[]): Array<{ item: Titled; marks: Range[] }> {
  const hits: Array<{ item: Titled; marks: Range[] }> = [];
  for (const item of titles) {
    const marks = matchAll(item.title, terms);
    if (marks !== null) hits.push({ item, marks });
  }
  return hits
    .sort((a, b) => Number(b.marks[0]![0] === 0) - Number(a.marks[0]![0] === 0) || a.item.title.length - b.item.title.length || a.item.title.localeCompare(b.item.title) || (a.item.id < b.item.id ? -1 : 1))
    .slice(0, MAX_TITLES);
}

export function SearchDialog({ titles, recent, offline, search, nameOf, onOpen, onClose }: SearchDialogProps) {
  const [query, setQuery] = useState("");
  const [server, setServer] = useState<Server>({ state: "idle" });
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const terms = useMemo(() => parseQuery(query), [query]);
  const typed = query.trim() !== "";
  // What the server is asked: the same words typed differently (a space more) are the same question.
  const key = terms.length === 0 ? "" : JSON.stringify(terms);
  // The latest search function: a new one on each of the workspace's renders must not ask again.
  const searchRef = useRef(search);
  searchRef.current = search;
  const queryRef = useRef(query);
  queryRef.current = query;

  useEffect(() => input.current?.focus(), []);

  // Asks the server once typing pauses, cancelling the request before; an answer to words no longer typed is dropped.
  useEffect(() => {
    if (key === "" || offline) {
      setServer({ state: "idle" });
      return;
    }
    setServer((now) => (now.state !== "idle" && now.key === key && now.state !== "waiting" ? now : { state: "waiting", key }));
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchRef.current(queryRef.current, controller.signal).then(
        (answer) => {
          if (!controller.signal.aborted) setServer({ state: "answered", key, answer });
        },
        (error: unknown) => {
          if (!controller.signal.aborted) setServer({ state: "failed", key, offline: error instanceof ApiError && error.status === 0 });
        },
      );
    }, WAIT_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, offline]);

  const byId = useMemo(() => new Map(titles.map((t) => [t.id, t])), [titles]);
  const titleHits = useMemo(() => (terms.length === 0 ? [] : rankTitles(titles, terms)), [titles, terms]);
  const listed = new Set(titleHits.map((h) => h.item.id));
  const answer = server.state === "answered" && server.key === key ? server.answer : null;
  const pageHits: SearchResult[] = answer === null ? [] : answer.results.filter((r) => !listed.has(r.pageId));
  const recentItems = typed ? [] : recent.flatMap((id) => byId.get(id) ?? []);

  const options: Option[] = [
    ...recentItems.map((t) => ({ key: `recent:${t.id}`, pageId: t.id, blockId: null, label: titleOf(t.title) })),
    ...titleHits.map(({ item }) => ({ key: `title:${item.id}`, pageId: item.id, blockId: null, label: titleOf(item.title) })),
    ...pageHits.map((r) => ({ key: `page:${r.pageId}`, pageId: r.pageId, blockId: r.blockId, label: titleOf(byId.get(r.pageId)?.title ?? r.title) })),
  ];
  const current = Math.min(active, options.length - 1);
  useEffect(() => setActive(0), [query]);

  const status = (() => {
    if (!typed) return recentItems.length === 0 ? "Type to search titles and the words on pages." : "";
    if (terms.length === 0) return "Type letters or numbers to search for.";
    if (offline) return titleHits.length === 0 ? "No titles match. Only titles are searched while you're offline." : "Only titles are searched while you're offline.";
    if (server.state === "failed" && server.key === key) {
      const why = server.offline ? "you seem to be offline" : "the server couldn't search just now";
      return titleHits.length === 0 ? `No titles match. Only titles were searched: ${why}.` : `Only titles were searched: ${why}.`;
    }
    if (answer === null) return titleHits.length === 0 ? "Searching the words on pages…" : "";
    const nothing = titleHits.length === 0 && pageHits.length === 0;
    const preparing = answer.preparing ? " Some pages are still being prepared for search, so not everything can be found yet." : "";
    return `${nothing ? "Nothing found." : ""}${preparing}`.trim();
  })();

  const open = (o: Option | undefined) => o !== undefined && onOpen(o.pageId, o.blockId);
  const onKeyDown = (e: React.KeyboardEvent) => {
    // Keys that pick or confirm an input method's conversion (Japanese, Chinese, Korean) are the input method's.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Tab") {
      // The field is the dialog's only stop: the page behind stays out of reach while it is open.
      e.preventDefault();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (options.length > 0) setActive((current + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      open(options[current]);
    }
  };
  const optionId = (o: Option) => `search-option-${o.key.replace(/[^A-Za-z0-9_-]/g, (c) => `_${c.codePointAt(0)!.toString(16)}`)}`;
  const optionProps = (o: Option) => {
    const i = options.indexOf(o);
    return {
      id: optionId(o),
      role: "option" as const,
      "aria-selected": i === current,
      className: i === current ? "active" : undefined,
      // Keeps the keyboard in the field.
      onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
      onClick: () => open(o),
      onMouseMove: () => i !== current && setActive(i),
    };
  };
  const segment = (s: SearchSegment, i: number): ReactNode => {
    if ("mention" in s) {
      const name = nameOf(s.mention.kind, s.mention.id);
      return <span key={i} className="mention">{s.mention.kind === "user" ? `@${name ?? "someone"}` : (name ?? "a page")}</span>;
    }
    return s.mark === true ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>;
  };
  const where = (t: Titled | undefined) => (t?.where === undefined ? null : <span className="where"> in {titleOf(t.where)}</span>);

  return (
    <div className="search-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="search-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Search"
        onKeyDown={onKeyDown}
        // A click anywhere in it but the field leaves the keyboard in the field.
        onMouseDown={(e) => e.target !== input.current && e.preventDefault()}
      >
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label="Search pages"
          aria-autocomplete="list"
          aria-expanded={options.length > 0}
          aria-controls="search-results"
          aria-activedescendant={options[current] === undefined ? undefined : optionId(options[current])}
          placeholder="Search"
          maxLength={200}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div id="search-results" role="listbox" aria-label="Results">
          {recentItems.length > 0 ? (
            <div role="group" aria-label="Recent">
              <h3 aria-hidden="true">Recent</h3>
              {recentItems.map((t) => {
                const o = options.find((x) => x.key === `recent:${t.id}`)!;
                return (
                  <div key={o.key} {...optionProps(o)}>
                    <span className="title">{titleOf(t.title)}</span>
                    {where(t)}
                  </div>
                );
              })}
            </div>
          ) : null}
          {titleHits.length > 0 ? (
            <div role="group" aria-label="Titles">
              <h3 aria-hidden="true">Titles</h3>
              {titleHits.map(({ item, marks }) => {
                const o = options.find((x) => x.key === `title:${item.id}`)!;
                return (
                  <div key={o.key} {...optionProps(o)}>
                    <span className="title">{item.title.trim() === "" ? "Untitled" : <Marked text={item.title} marks={marks} />}</span>
                    {where(item)}
                  </div>
                );
              })}
            </div>
          ) : null}
          {pageHits.length > 0 ? (
            <div role="group" aria-label="In pages">
              <h3 aria-hidden="true">In pages</h3>
              {pageHits.map((r) => {
                const o = options.find((x) => x.key === `page:${r.pageId}`)!;
                return (
                  <div key={o.key} {...optionProps(o)}>
                    <span className="title">{o.label}</span>
                    {where(byId.get(r.pageId))}
                    {r.snippet.length > 0 ? <span className="snippet">{r.snippet.map(segment)}</span> : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
        <p className="search-status" role="status">
          {status}
        </p>
      </div>
    </div>
  );
}
