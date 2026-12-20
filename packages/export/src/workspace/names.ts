import { FILES_DIR, RESERVED, type ExportPage } from "./format.ts";

/**
 * Where each page goes in the export's tree (docs/design/workspace-export.md, "The layout"). Folders mirror the tree:
 * a page with pages under it is a folder holding its own text as `index.md`, a page with none is a file, and a database
 * is a folder holding `<Name>.csv`, `<Name>.schema.yaml` and its rows' files. Names come from titles, made safe on
 * every common file system, short, and unique among their siblings however a file system compares names.
 */

/** A name's most UTF-8 bytes, before its extension and any " (2)". */
export const NAME_BYTES = 60;
/**
 * The importer's limits on a path (packages/import's LIMITS), less room for what can follow a folder's path: a folder
 * above the whole export when it's unzipped, and a database's `/<name> (nn).schema.yaml`, each at most NAME_BYTES.
 */
export const MAX_PATH_CHARS = 1024 - 2 * (NAME_BYTES + 1) - " (99).schema.yaml".length - 32;
export const MAX_SEGMENTS = 64 - 2;
/** Where a branch too deep or too long for those limits continues; `_exact` keeps where it belongs. */
export const DEEP_DIR = "_deep";

/** Names that Windows takes for devices: the part before the first dot, whatever follows it. */
const WINDOWS = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\..*)?$/i;
/** A folder's own page, to the importer (packages/import's INDEX_NAMES): a page with these names gets another. */
const INDEX = /^(index|readme)$/i;
/** Characters no common file system takes in a name, `%` (which importers may decode), and control characters. */
const UNSAFE = /[<>:"/\\|?*%\u0000-\u001f\u007f-\u009f]/g;

/** Text cut to at most `max` UTF-8 bytes, at a code point. */
export function cutBytes(text: string, max: number): string {
  let bytes = 0;
  let out = "";
  for (const char of text) {
    const size = new TextEncoder().encode(char).length;
    if (bytes + size > max) break;
    bytes += size;
    out += char;
  }
  return out;
}

/** A title as a file or folder name, without extension: safe, short and never empty. */
export function safeName(title: string): string {
  let name = title.normalize("NFC").replace(UNSAFE, "_").replace(/\s+/g, " ").trim();
  name = cutBytes(name, NAME_BYTES).trim();
  // Windows drops trailing dots and spaces; a leading dot hides a file elsewhere.
  name = name.replace(/[. ]+$/, "").replace(/^\./, "_");
  if (name === "") return "Untitled";
  if (WINDOWS.test(name)) {
    const dot = name.indexOf(".");
    return dot < 0 ? `${name} (page)` : `${name.slice(0, dot).trimEnd()} (page)${name.slice(dot)}`;
  }
  return name;
}

/** How file systems compare names: NFC and case folded (upper then lower, so a final sigma folds as the others do). */
export const foldName = (name: string): string => name.normalize("NFC").toUpperCase().toLowerCase();
const key = foldName;

export type Place = {
  /** The page's Markdown file, or null for a database (whose rows hold the text). */
  readonly file: string | null;
  /** The folder of a page with pages under it, or of a database; null for a page with none. */
  readonly dir: string | null;
  /** A database's CSV and schema files. */
  readonly csv: string | null;
  readonly schema: string | null;
};

const byOrder = (a: ExportPage, b: ExportPage) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Every page's place. A page whose parent isn't among `pages` is placed at the top. Siblings are ordered by sort key,
 * so a name's " (2)" goes to the later one, the same way every time.
 */
export function placePages(pages: readonly ExportPage[]): Map<string, Place> {
  const ids = new Set(pages.map((p) => p.id));
  const children = new Map<string | null, ExportPage[]>();
  for (const page of pages) {
    const parent = page.parentId !== null && ids.has(page.parentId) && page.parentId !== page.id ? page.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(page);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort(byOrder);

  const places = new Map<string, Place>();
  // Per folder: the names pages took (so siblings differ before their extensions too), and every entry really in it,
  // file or folder, so a file can never share a path with a folder, nor with a database's own files or index.md.
  const taken = new Map<string, { names: Set<string>; entries: Set<string>; next: Map<string, number> }>();
  const folder = (dir: string) => {
    let f = taken.get(dir);
    if (f === undefined) {
      const top = dir === "" ? [...RESERVED, DEEP_DIR].map(key) : [];
      f = { names: new Set(top), entries: new Set([...top, key("index.md")]), next: new Map() };
      taken.set(dir, f);
    }
    return f;
  };
  const claim = (dir: string, wanted: string, entry: (name: string) => string): string => {
    const f = folder(dir);
    let name = wanted;
    // Counting on from where the last sibling of this name stopped, so many of one name stay linear.
    let n = f.next.get(key(wanted)) ?? 2;
    while (f.names.has(key(name)) || f.entries.has(key(entry(name)))) {
      name = `${wanted} (${n})`;
      n += 1;
    }
    f.next.set(key(wanted), n);
    f.names.add(key(name));
    f.entries.add(key(entry(name)));
    return name;
  };

  const place = (page: ExportPage, dir: string, depth: number, seen: Set<string>) => {
    if (seen.has(page.id)) return;
    seen.add(page.id);
    const kids = children.get(page.id) ?? [];
    let name = safeName(page.title);
    if (kids.length === 0 && page.kind !== "database" && INDEX.test(name)) name = `${name} (page)`;
    let at = dir;
    let level = depth;
    // A branch past the limits continues under _deep, by the page's id so it can't collide.
    if (level >= MAX_SEGMENTS || `${dir}/${name}`.length > MAX_PATH_CHARS) {
      at = DEEP_DIR;
      level = 1;
      name = `${name} ${page.id.slice(-8)}`;
    }
    const isFolder = page.kind === "database" || kids.length > 0;
    name = claim(at, name, (n) => (isFolder ? n : `${n}.md`));
    const path = at === "" ? name : `${at}/${name}`;
    if (page.kind === "database") {
      places.set(page.id, { file: null, dir: path, csv: `${path}/${name}.csv`, schema: `${path}/${name}.schema.yaml` });
      // A row can't take the database's own files' names, as a file or a folder.
      const own = folder(path);
      for (const file of [`${name}.csv`, `${name}.schema.yaml`]) own.entries.add(key(file));
    } else if (kids.length > 0) {
      places.set(page.id, { file: `${path}/index.md`, dir: path, csv: null, schema: null });
    } else {
      places.set(page.id, { file: `${path}.md`, dir: null, csv: null, schema: null });
    }
    for (const kid of kids) place(kid, path, level + 1, seen);
  };
  const seen = new Set<string>();
  for (const top of children.get(null) ?? []) place(top, "", 1, seen);
  // Pages in a loop of parents reach none of the above: each starts at the top.
  for (const page of [...pages].sort(byOrder)) if (!seen.has(page.id)) place(page, "", 1, seen);
  return places;
}

/** A path as a Markdown link's address: each segment encoded, parentheses too, so nothing in it is syntax. */
export function href(path: string): string {
  return path
    .split("/")
    .map((s) => (s === ".." ? s : encodeURIComponent(s).replace(/[()!'*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)))
    .join("/");
}

/** `to` relative to the folder of the file `from`. */
export function relative(from: string, to: string): string {
  const a = from.split("/").slice(0, -1);
  const b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i += 1;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
}

/** Where an attachment's bytes go: a folder per hash, under its own name made safe. */
export function filePath(sha256: string, name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).replace(/[^A-Za-z0-9]/g, "").slice(0, 10) : "";
  const base = safeName(dot > 0 ? name.slice(0, dot) : name);
  return `${FILES_DIR}/${sha256.slice(0, 2)}/${sha256}/${ext === "" ? base : `${base}.${ext}`}`;
}
