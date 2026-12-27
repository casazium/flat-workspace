import { hiddenFolder } from "./archive/noise.ts";
import type { LinkTarget } from "./build.ts";
import { textOf } from "./ir.ts";
import { dirname, extension, namesFile } from "./paths.ts";
import { because } from "./reasons.ts";
import type { Reporter } from "./report.ts";
import type { Block, FrontMatterValue, Inline, LinkRef, TableCell } from "./types.ts";

/**
 * What a name in double brackets means (docs/design/guided-import.md, part 1; decision 0152). Known only once every
 * file is read, so a page's links are settled here, between reading and building. A name that means nothing, or could
 * mean several things, leaves the text as it would be read without this.
 */

type Kind = "page" | "table" | "folder" | "file";
type Found = Extract<LinkTarget, { kind: "page" | "attachment" }>;
type Entry = { path: string; kind: Kind; target: Found };
/** Pages before tables, before folders, before other files, when one name could be any of them. */
const KINDS: readonly Kind[] = ["page", "table", "folder", "file"];
const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg"]);
/** Files listed for a name that could mean several, and folders of a path a name can start from. */
const MAX_LISTED = 5;
const MAX_STEPS = 32;

const fold = (text: string) => text.normalize("NFC").toLowerCase();
/** A path without its page's or table's extension: what people write for it. */
const bare = (path: string) => path.replace(/\.(?:md|markdown|html?|csv|tsv)$/i, "");

export type Looked = { found: Found } | { several: string[]; more: number; files: boolean } | null;

/** A name with `.` and `..` steps, from a folder; null when it leaves the import. */
function stepped(dir: string, name: string): string | null {
  const parts = dir === "" ? [] : dir.split("/");
  for (const step of name.split("/")) {
    if (step === "" || step === ".") continue;
    if (step !== "..") parts.push(step);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/");
}

/** What one name could mean. Worked out once, however many links use it: thousands of files can share a name. */
class Meanings {
  private entries: Entry[] = [];
  private ready: { byFolder: Map<string, Entry | null>; only: Entry | null; several: Looked } | null = null;

  add(entry: Entry): void {
    if (this.entries.at(-1) !== entry) this.entries.push(entry);
    this.ready = null;
  }

  /** Those written with these capitals, when two files' names differ only in that. */
  exactly(path: string): Entry | undefined {
    const same = this.entries.filter((e) => e.path === path || bare(e.path) === path);
    return KINDS.map((k) => same.filter((e) => e.kind === k)).find((some) => some.length > 0)?.[0];
  }

  /** The one it means in a file in `folder`: the only one, else the one beside the file. */
  pick(folder: string): Looked {
    if (this.ready === null) {
      const kind = KINDS.find((k) => this.entries.some((e) => e.kind === k));
      const all = this.entries.filter((e) => e.kind === kind);
      // A picture people can see comes before one in a hidden folder, such as a deleted copy of it.
      const seen = all.filter((e) => hiddenFolder(e.path, false) === null);
      const alike = seen.length > 0 ? seen : all;
      const byFolder = new Map<string, Entry | null>();
      for (const e of alike) byFolder.set(dirname(e.path), byFolder.has(dirname(e.path)) ? null : e);
      const several = alike.map((e) => e.path).sort().slice(0, MAX_LISTED);
      this.ready = { byFolder, only: alike.length === 1 ? alike[0]! : null, several: { several, more: alike.length - several.length, files: kind === "file" } };
    }
    const one = this.ready.only ?? this.ready.byFolder.get(folder);
    return one ? { found: one.target } : this.ready.several;
  }
}

export class Names {
  /** By whole path, by each end of a path (`b/c` of `a/b/c`), and by alias; each with and without its extension. */
  private readonly byPath = new Map<string, Meanings>();
  private readonly byEnd = new Map<string, Meanings>();
  private readonly byAlias = new Map<string, Meanings>();

  add(path: string, kind: Kind, target: Found, properties: Readonly<Record<string, FrontMatterValue>> = {}): void {
    const entry: Entry = { path, kind, target };
    const put = (map: Map<string, Meanings>, key: string) => {
      let at = map.get(key);
      if (at === undefined) map.set(key, (at = new Meanings()));
      at.add(entry);
    };
    const whole = fold(path);
    for (const written of kind === "page" || kind === "table" ? new Set([whole, bare(whole)]) : [whole]) {
      put(this.byPath, written);
      let from = written.length;
      for (let step = 0; step < MAX_STEPS && from > 0; step++) {
        from = written.lastIndexOf("/", from - 1);
        put(this.byEnd, written.slice(from + 1));
        if (from === -1) break;
      }
    }
    for (const key of ["aliases", "alias"]) {
      const value = properties[key]?.value;
      for (const alias of Array.isArray(value) ? value : [value]) if (typeof alias === "string" && alias.trim() !== "") put(this.byAlias, fold(alias.trim()));
    }
  }

  /** What `name` means in the file at `from`: a path from its folder or the top, then a name, then an alias. */
  look(name: string, from: string): Looked {
    const wanted = name.replaceAll("\\", "/").trim();
    const folder = dirname(from);
    for (const dir of new Set([folder, ""])) {
      const path = stepped(dir, wanted);
      const here = path === null ? undefined : this.byPath.get(fold(path));
      if (here === undefined) continue;
      const same = here.exactly(path!.normalize("NFC"));
      return same ? { found: same.target } : here.pick(folder);
    }
    const end = fold(wanted).split("/").filter((s) => s !== "" && s !== "." && s !== "..").join("/");
    return (this.byEnd.get(end) ?? this.byAlias.get(fold(wanted)))?.pick(folder) ?? null;
  }
}

type Bracket = Extract<Inline, { k: "bracket" }>;
/** A link's outcome, for the count at the top of the report: it works, or it points to nothing. */
export type CountLink = (works: boolean) => void;

function settle(item: Bracket, names: Names, from: string, report: Reporter, count: CountLink): Inline[] {
  const raw = item.raw.replaceAll("\\|", "|");
  const bar = raw.indexOf("|");
  const name = (bar === -1 ? raw : raw.slice(0, bar)).trim();
  let words = bar === -1 ? "" : raw.slice(bar + 1).trim();
  let part: string | null = null;
  let looked = name === "" ? null : names.look(name, from);
  // A `#` can be in a file's name, so the whole is tried first.
  const hash = name.indexOf("#");
  if (looked === null && hash > 0) {
    looked = names.look(name.slice(0, hash), from);
    part = name.slice(hash);
  }
  const line = item.line;
  if (looked === null || "several" in looked) {
    const written = `${item.embed ? "!" : ""}[[${raw}]]`;
    if (looked === null) report.add("link", "approximate", { reason: because("bracket-link-unknown"), line, preserved: written });
    else report.add("link", "approximate", { reason: because("bracket-link-several"), line, preserved: `${written}: ${looked.several.join(", ")}${looked.more > 0 ? `, and ${looked.more} more` : ""}` });
    if (looked === null ? !namesFile(name) : !looked.files) count(false);
    return item.ordinary;
  }
  const target: Found = { ...looked.found, fragment: part };
  if (item.embed && target.kind === "attachment" && IMAGES.has(extension(target.path))) {
    const parts = words === "" ? [] : words.split("|");
    const sized = parts.length > 0 && /^\d+(?:x\d+)?$/.test(parts.at(-1)!.trim());
    const alt = (sized ? parts.slice(0, -1) : parts).join("|").trim();
    return [{ k: "image", src: target.path, alt, title: null, target, ...(sized ? { note: { reason: because("image-size") } } : {}) }];
  }
  if (target.kind === "attachment") return [{ k: "text", text: words === "" ? target.name : words, marks: [], link: { href: target.path, title: null, target } }];
  const link: LinkRef = { href: name, title: null, target };
  const shown = target.title;
  // What isn't shown is named in the report: the part it pointed to, and its own words.
  const left = [part ?? "", words === shown ? "" : words].filter((x) => x !== "").join("|");
  if (item.embed) link.note = { reason: because("page-embedded"), ...(left === "" ? {} : { preserved: left }) };
  else if (left !== "") link.note = { reason: because(part === null ? "link-words-left-out" : "link-fragment"), preserved: left };
  return [{ k: "text", text: shown, marks: [], link }];
}

/** A page's blocks with every bracketed name settled. The readers' depth limit bounds the walk. */
export function settleBrackets(blocks: readonly Block[], names: Names, from: string, report: Reporter, count: CountLink): Block[] {
  const inlines = (items: readonly Inline[]): Inline[] => items.flatMap((i) => (i.k === "bracket" ? settle(i, names, from, report, count) : [i]));
  const all = (some: readonly Block[]): Block[] => some.map(one);
  const one = (block: Block): Block => {
    switch (block.k) {
      case "paragraph":
      case "heading":
        return { ...block, children: inlines(block.children) };
      case "list":
        return { ...block, items: block.items.map(all) };
      case "table":
        return { ...block, rows: block.rows.map((row) => row.map((cell): TableCell => ({ ...cell, blocks: all(cell.blocks) }))) };
      case "code":
      case "divider":
        return block;
      default:
        return { ...block, children: all(block.children) };
    }
  };
  return all(blocks);
}

const WRITTEN = /\[\[[^[\]\r\n]{1,1000}\]\]/g;
const notRead = (text: string, report: Reporter, line?: number): void => {
  for (const m of text.matchAll(WRITTEN)) if (m[0].slice(2, -2).trim() !== "") report.add("link", "approximate", { reason: because("bracket-link-not-read"), line, preserved: m[0] });
};

/** Names in double brackets where none is read: among other words in a table's cell. */
export const reportInCell = (cell: string, report: Reporter, line: number): void => {
  if (cell.includes("[[")) notRead(cell, report, line);
};

/** The same in an HTML page's text, and in the fields at the top of a page, which stay as they were. */
export function reportUnread(page: { format: string | null; blocks: readonly Block[]; properties: Readonly<Record<string, FrontMatterValue>> }, report: Reporter): void {
  const field = (value: unknown): void => {
    if (typeof value === "string") notRead(value, report);
    else if (Array.isArray(value)) {
      // `up: [[Plan]]` without quotes is, to YAML, a list in a list.
      const inner: unknown = value.length === 1 ? value[0] : undefined;
      if (Array.isArray(inner) && inner.every((v) => typeof v === "string" || typeof v === "number")) notRead(`[[${inner.join(", ")}]]`, report);
      else value.forEach(field);
    }
  };
  for (const { value } of Object.values(page.properties)) field(value);
  if (page.format !== "html") return;
  const blocks = (some: readonly Block[]): void => {
    for (const block of some) {
      if (block.k === "paragraph" || block.k === "heading") notRead(textOf(block.children), report);
      else if (block.k === "list") block.items.forEach(blocks);
      else if (block.k === "table") block.rows.forEach((row) => row.forEach((cell) => blocks(cell.blocks)));
      else if (block.k !== "code" && block.k !== "divider") blocks(block.children);
    }
  };
  blocks(page.blocks);
}

/**
 * A table cell holding only `[[Name]]`: its own words, or its name as written; null for any other cell. A folder or a
 * `#` in it is kept, since one file can't tell `[[and/or]]` from a path.
 */
export function bracketedCell(cell: string): string | null {
  if (!cell.startsWith("[[") || !cell.endsWith("]]")) return null;
  const inner = cell.slice(2, -2);
  if (/[[\]\r\n]/.test(inner)) return null;
  const bar = inner.indexOf("|");
  const name = bare((bar === -1 ? inner : inner.slice(0, bar)).trim());
  const words = bar === -1 ? "" : inner.slice(bar + 1).trim();
  const sized = namesFile(name) && /^\d+(?:x\d+)?$/.test(words);
  return words !== "" && !sized ? words : name === "" ? null : name;
}
