import { checkReport, type ImportBundle, type ProseMirrorJson, type ReasonCode, type ReportItem } from "@workspace/import";
import type { Batch, Made } from "./plan.ts";

/**
 * What the import screen shows as an import moves and once it's done (docs/design/guided-import.md, part 3; decision
 * 0198): how far it is in pages and rows, a few pages worth opening, and what to put right by hand. All of it is worked
 * out from the export's bundle and the plan, and nothing here can stop an import.
 */

/** How many pages and rows are written, of how many this import writes. */
export type Moved = { pages: number; rows: number; ofPages: number; ofRows: number };
/** Where a file or folder of the export went: its page, table (with its rows) or row, and whether this import wrote it or found it unchanged. */
export type Place = Made & { row?: true; rows?: number; wrote: boolean };
/** A page worth opening, and what's in it to look at: links to other pages, tables, things that changed, a table's rows. */
export type Worth = Made & { links: number; tables: number; changed: number; rows: number };
/**
 * One kind of thing to put right by hand: the pages it's on, the files it's in that made no page, and how many more
 * there are than those named.
 */
export type Fix = { label: string; plain: string | null; count: number; pages: Made[]; files: string[]; more: number };
export type After = { look: Worth[]; fix: Fix[] };

export const LOOK_MAX = 5;
export const LOOK_MIN = 3;
export const FIX_MAX = 10;
export const FIX_NAMES = 5;

/** What each batch brings the count to, in order. */
export function movedBy(batches: readonly Batch[]): Moved[] {
  let pages = 0;
  let rows = 0;
  const sums = batches.map((batch) => {
    // A row made from a page has a body too: it's counted once, as a row, whichever of the two is written.
    const rowIds = new Set(batch.rowRecords.map((r) => r.pageId));
    const rowsHere = new Set<string>();
    for (const op of batch.ops) {
      if (op.table === "page" && op.op === "PUT" && op.data["kind"] === "page") pages++;
      else if ((op.table === "page" && op.op === "PUT" && op.data["kind"] === "row") || (op.table === "row_values" && op.op === "PATCH")) rowsHere.add(op.id);
    }
    for (const r of batch.replaces) rowIds.has(r.pageId) ? rowsHere.add(r.pageId) : pages++;
    rows += rowsHere.size;
    return { pages, rows };
  });
  return sums.map((s) => ({ ...s, ofPages: pages, ofRows: rows }));
}

/** Differences not worth sending anyone to a page for: the link or the text is there, and works. */
const FINE: ReadonlySet<ReasonCode> = new Set(["link-became-mention", "link-label-not-title", "link-label-not-file", "link-file-reference", "link-words-left-out", "encoding-detected"]);

/** What a person would put right by hand. So is anything that failed, and any whole file that wasn't read. */
const BY_HAND: ReadonlySet<ReasonCode> = new Set([
  "link-unresolved",
  "bracket-link-unknown",
  "bracket-link-several",
  "bracket-link-not-read",
  "reference-undefined",
  "image-missing",
  "image-data-url",
  "image-in-table",
  "file-kept-as-text",
  "file-dropped",
  "table-too-large",
  "table-cell-flattened",
  "table-merged-cells",
  "yaml-invalid",
  "yaml-key-collision",
  "encoding-replaced",
  "hidden-note-kept",
  "math-kept",
  "delimiter-unsure",
  "quote-unterminated",
  "formula-text",
]);
const unread = (item: ReportItem) => item.outcome === "skipped" && (item.construct === "file" || item.construct === "path");
const byHand = (item: ReportItem) => item.outcome === "failed" || unread(item) || (item.outcome !== "exact" && item.code !== undefined && BY_HAND.has(item.code));

function inside(doc: ProseMirrorJson): { links: number; tables: number } {
  const found = { links: 0, tables: 0 };
  const visit = (node: ProseMirrorJson): void => {
    if (node.type === "pageLink" || (node.type === "mention" && node.attrs?.["kind"] === "page")) found.links++;
    if (node.type === "table") found.tables++;
    node.content?.forEach(visit);
  };
  visit(doc);
  return found;
}

/**
 * The pages worth opening: the one with the most changes, the one with the most links, the one with the most tables,
 * and the largest table, then the next of each, up to LOOK_MAX. With fewer than LOOK_MIN of those, others are added.
 */
function worthOpening(bundle: ImportBundle, places: ReadonlyMap<string, Place>): Worth[] {
  const changed = new Map<string, number>();
  for (const item of bundle.report.items) if (item.outcome !== "exact" && (item.code === undefined || !FINE.has(item.code))) changed.set(item.file, (changed.get(item.file) ?? 0) + item.count);
  const worth = (path: string, counts: { links: number; tables: number; rows: number }): Worth[] => {
    const place = places.get(path);
    if (place === undefined || !place.wrote || place.row === true) return [];
    return [{ id: place.id, title: place.title, kind: place.kind, ...counts, changed: changed.get(path) ?? 0 }];
  };
  // A page made for a folder without one of its own has nothing on it.
  const pages = bundle.pages.flatMap((p) => (p.sourceHash === null ? [] : worth(p.path, { ...inside(p.doc), rows: 0 })));
  // From the plan rather than the bundle: a folder of pages can have become a database.
  const tables = [...places].flatMap(([path, place]) => (place.kind === "database" ? worth(path, { links: 0, tables: 0, rows: place.rows ?? 0 }) : []));
  const all = [...pages, ...tables];
  // Ties keep the export's order, so the same import always names the same pages.
  const by = (key: "links" | "tables" | "changed" | "rows") => all.filter((w) => w[key] > 0).sort((a, b) => b[key] - a[key]);
  const lists = [by("changed"), by("links"), by("tables"), by("rows")];
  const out = new Map<string, Worth>();
  for (let i = 0; out.size < LOOK_MAX && lists.some((l) => i < l.length); i++) {
    for (const list of lists) {
      const next = list[i];
      if (next !== undefined && out.size < LOOK_MAX) out.set(next.id, next);
    }
  }
  for (const w of all) if (out.size < LOOK_MIN) out.set(w.id, w);
  return [...out.values()];
}

function toFix(bundle: ImportBundle, places: ReadonlyMap<string, Place>): Fix[] {
  const known = new Set([...bundle.pages, ...bundle.databases].map((p) => p.path));
  // Of what this import wrote, and of files that made no page. A page left as it was isn't this import's to mend.
  const items = bundle.report.items.filter((item) => byHand(item) && (places.get(item.file)?.wrote === true || !known.has(item.file)));
  const report = checkReport({ ...bundle, report: { items } });
  // The most common first, so what's cut off is the rarest.
  const changes = [...report.changes].sort((a, b) => b.count - a.count).slice(0, FIX_MAX);
  return changes.map((change) => {
    const pages = change.files.flatMap((f) => (places.has(f) ? [places.get(f)!] : [])).map(({ id, title, kind }) => ({ id, title, kind }));
    const files = change.files.filter((f) => !places.has(f));
    const named = { pages: pages.slice(0, FIX_NAMES), files: files.slice(0, Math.max(0, FIX_NAMES - pages.length)) };
    return { label: change.label, plain: change.plain, count: change.count, ...named, more: change.files.length - named.pages.length - named.files.length };
  });
}

/** `left`: the paths the import didn't write after all, as a page changed here meanwhile. */
export function afterImport(bundle: ImportBundle, places: ReadonlyMap<string, Place>, left: ReadonlySet<string> = new Set()): After {
  const written = new Map([...places].map(([path, place]) => [path, left.has(path) ? { ...place, wrote: false } : place]));
  return { look: worthOpening(bundle, written), fix: toFix(bundle, written) };
}

/** What an import's result names of the workspace's pages. */
export type Naming = { top?: Made[]; look?: Worth[]; fix?: Fix[] };

/** The ids of every page a result names. */
export const namedIn = (result: Naming): string[] => [...(result.top ?? []), ...(result.look ?? []), ...(result.fix ?? []).flatMap((f) => f.pages)].map((p) => p.id);

/** A result with each page it names changed, or no longer named where `change` gives null. */
function eachPage<T extends Naming>(result: T, change: (page: Made) => string | null): T {
  const named = <M extends Made>(list: readonly M[]): M[] =>
    list.flatMap((m) => {
      const title = change(m);
      return title === null ? [] : [{ ...m, title }];
    });
  return {
    ...result,
    ...(result.top === undefined ? {} : { top: named(result.top) }),
    ...(result.look === undefined ? {} : { look: named(result.look) }),
    ...(result.fix === undefined ? {} : {
          fix: result.fix.flatMap((f) => {
            const pages = named(f.pages);
            // Nowhere left to mend it.
            return pages.length + f.files.length + f.more === 0 ? [] : [{ ...f, pages }];
          }),
        }),
  };
}

/** The pages named as `titles` has them, and without those it doesn't have. */
export const renamed = <T extends Naming>(result: T, titles: ReadonlyMap<string, string>): T => eachPage(result, (p) => titles.get(p.id) ?? null);
/** Without the pages in `gone`: one deleted for good isn't named anywhere (decision 0164). */
export const withoutPages = <T extends Naming>(result: T, gone: ReadonlySet<string>): T => eachPage(result, (p) => (gone.has(p.id) ? null : p.title));
