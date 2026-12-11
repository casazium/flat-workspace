import { LIMITS } from "./limits.ts";
import { propertyFor } from "./readers/csv.ts";
import { inferColumn } from "./readers/infer.ts";
import { clean, idOf, sha256 } from "./text.ts";
import type { FrontMatterValue, ImportBundle, ImportColumn, ImportDatabase, ImportPage, ImportRow, JsonValue } from "./types.ts";

/**
 * Folders of Markdown pages that share front matter, offered as databases (M4 PR 4; docs/design/m4-import.md,
 * question 4; decision 0063): the folder becomes the database, each page a row whose cells are its front matter and
 * whose body is the page's. Pure, over a bundle the readers made, so the check, the preview and the writer agree.
 *
 * A folder qualifies when it is a plain folder (no index page of its own) holding only Markdown pages, at least
 * MIN_FOLDER_ROWS, none with pages of its own; every page has front matter; and the keys are mostly shared: those in
 * at least half the pages are at least half of all the keys, and every page has one of them.
 *
 * The database keeps the folder's id and each row its page's id, so links to the folder and to its pages reach the
 * database and its rows.
 */

export const MIN_FOLDER_ROWS = 2;

/** A front matter value as a cell's text, as the CSV reader would have it. */
export function cellText(property: FrontMatterValue | undefined): string {
  if (property === undefined || property.value === null) return "";
  if (property.raw !== null) return property.raw.trim();
  const { value } = property;
  if (typeof value === "string") return clean(value).trim();
  if (Array.isArray(value) && value.every((v) => typeof v !== "object" || v === null)) return value.map((v) => String(v ?? "")).join(", ");
  return JSON.stringify(value);
}

/** The keys that become columns: in order of first use, without a `title` that only repeats each page's title. */
function keysOf(pages: readonly ImportPage[]): string[] {
  const keys: string[] = [];
  for (const page of pages) for (const key of Object.keys(page.properties)) if (!keys.includes(key)) keys.push(key);
  return keys.filter((key) => !(key.toLowerCase() === "title" && pages.every((p) => p.properties[key] === undefined || cellText(p.properties[key]) === p.title)));
}

/**
 * A key whose values are YAML lists of plain values on every page that has it, at least one with something in it,
 * becomes a multi-select (M4 PR 5): each page's items, as option names. Null when the key isn't one.
 */
function listsOf(pages: readonly ImportPage[], key: string): string[][] | null {
  const out: string[][] = [];
  let any = false;
  for (const page of pages) {
    const value = page.properties[key]?.value ?? null;
    if (value === null) {
      out.push([]);
      continue;
    }
    if (!Array.isArray(value) || value.some((v) => v === null || typeof v === "object")) return null;
    const names = value.map((v) => clean(String(v)).trim()).filter((v) => v !== "");
    // An option name with ", " in it would read back as two, so such a list stays text.
    if (names.some((name) => name.includes(", "))) return null;
    if (names.length > 0) any = true;
    out.push(names);
  }
  return any ? out : null;
}

function qualifies(pages: readonly ImportPage[]): boolean {
  if (pages.length < MIN_FOLDER_ROWS) return false;
  if (pages.some((p) => Object.keys(p.properties).length === 0)) return false;
  const uses = new Map<string, number>();
  for (const page of pages) for (const key of Object.keys(page.properties)) uses.set(key, (uses.get(key) ?? 0) + 1);
  const shared = new Set([...uses].filter(([, n]) => n * 2 >= pages.length).map(([key]) => key));
  return shared.size * 2 >= uses.size && pages.every((p) => Object.keys(p.properties).some((key) => shared.has(key)));
}

/** The folders of `bundle` that can be imported as databases, each as the database it would be. */
export function folderDatabases(bundle: Pick<ImportBundle, "pages" | "databases">): ImportDatabase[] {
  const children = new Map<string, ImportPage[]>();
  for (const page of bundle.pages) if (page.parentId !== null) children.set(page.parentId, [...(children.get(page.parentId) ?? []), page]);
  const holdsDatabase = new Set(bundle.databases.map((d) => d.parentId));
  const out: ImportDatabase[] = [];
  for (const folder of bundle.pages) {
    const pages = children.get(folder.id) ?? [];
    if (folder.sourceHash !== null || holdsDatabase.has(folder.id)) continue;
    // Only Markdown pages (a page with a source), none a folder or a page with pages of its own.
    if (pages.some((p) => p.sourceHash === null || !/\.(md|markdown)$/i.test(p.path) || children.has(p.id))) continue;
    if (!qualifies(pages)) continue;
    const keys = keysOf(pages).slice(0, LIMITS.csvColumns);
    const cells = pages.map((p) => keys.map((key) => cellText(p.properties[key])));
    const inferred = keys.map((key, c) => inferColumn(key, cells.map((row) => row[c]!)));
    const optionId = (column: number) => (value: string) => idOf("opt", folder.path, column, value);
    const lists = keys.map((key) => listsOf(pages, key));
    const columns: ImportColumn[] = inferred.map((inf, c) => {
      const list = lists[c];
      if (list) {
        const options = [...new Set(list.flat())].map((name) => ({ id: optionId(c)(name), name }));
        return { property: { id: idOf("p", folder.path, c), name: clean(keys[c]!), version: 0, deletedAt: null, type: "multiSelect", options }, confidence: "certain", candidates: [] };
      }
      return { property: propertyFor(idOf("p", folder.path, c), keys[c]!, inf, optionId(c)), confidence: inf.confidence, candidates: inf.candidates, ...(inf.note ? { note: inf.note } : {}) };
    });
    const rows: ImportRow[] = pages.map((page, r) => ({
      id: page.id,
      raw: cells[r]!,
      values: inferred.map((inf, c): JsonValue | null => {
        const list = lists[c]?.[r];
        if (list) return list.length === 0 ? null : [...new Set(list)].map(optionId(c));
        const cell = cells[r]![c]!;
        if (cell === "") return null;
        return inf.type === "select" ? optionId(c)(cell) : inf.convert(cell);
      }),
    }));
    out.push({
      id: folder.id,
      path: folder.path,
      parentId: folder.parentId,
      name: folder.title,
      sourceHash: sha256(pages.map((p) => `${p.path}\u0000${p.sourceHash}`).join("\u0001")),
      outputHash: sha256(JSON.stringify({ columns, rows })),
      columns,
      rows,
    });
  }
  return out;
}
