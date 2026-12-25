import type { LinkTarget } from "./build.ts";
import { basename, dirname, extension, namesFile } from "./paths.ts";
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

const fold = (text: string) => text.normalize("NFC").toLowerCase();
/** A path without its page's or table's extension: what people write for it. */
const bare = (path: string) => path.replace(/\.(?:md|markdown|html?|csv|tsv)$/i, "");
const join = (dir: string, name: string) => (dir === "" ? name : `${dir}/${name}`);

export type Looked = { found: Found } | { several: string[] } | null;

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

export class Names {
  /** Entries by the last part of their path, with and without its extension. */
  private readonly byName = new Map<string, Entry[]>();
  private readonly byAlias = new Map<string, Entry[]>();

  add(path: string, kind: Kind, target: Found, properties: Readonly<Record<string, FrontMatterValue>> = {}): void {
    const entry: Entry = { path, kind, target };
    const put = (map: Map<string, Entry[]>, key: string) => {
      const at = map.get(key);
      if (at === undefined) map.set(key, [entry]);
      else if (!at.includes(entry)) at.push(entry);
    };
    put(this.byName, fold(basename(path)));
    if (kind === "page" || kind === "table") put(this.byName, fold(bare(basename(path))));
    for (const key of ["aliases", "alias"]) {
      const value = properties[key]?.value;
      for (const alias of Array.isArray(value) ? value : [value]) if (typeof alias === "string" && alias.trim() !== "") put(this.byAlias, fold(alias.trim()));
    }
  }

  private pick(entries: readonly Entry[], from: string): Looked {
    const kind = KINDS.find((k) => entries.some((e) => e.kind === k));
    if (kind === undefined) return null;
    const alike = entries.filter((e) => e.kind === kind);
    const only = (some: readonly Entry[]) => (some.length === 1 ? some[0]! : undefined);
    const one = only(alike) ?? only(alike.filter((e) => dirname(e.path) === dirname(from)));
    return one ? { found: one.target } : { several: alike.map((e) => e.path).sort() };
  }

  /** What `name` means in the file at `from`: a path from its folder or the top, then a name, then an alias. */
  look(name: string, from: string): Looked {
    const wanted = name.replaceAll("\\", "/").trim();
    const last = fold(basename(wanted.replace(/\/+$/, "")));
    const alike = this.byName.get(last) ?? [];
    const matches = (e: Entry, path: string) => fold(e.path) === path || fold(bare(e.path)) === path;
    for (const dir of [dirname(from), ""]) {
      const path = stepped(dir, wanted);
      if (path === null || path === "") continue;
      const here = alike.filter((e) => matches(e, fold(path)));
      // Two files whose names differ only in capitals: the one written the same way.
      const same = here.filter((e) => e.path === path.normalize("NFC") || bare(e.path) === path.normalize("NFC"));
      const looked = this.pick(same.length > 0 ? same : here, from);
      if (looked !== null) return looked;
    }
    const tail = fold(wanted).split("/").filter((s) => s !== "" && s !== "." && s !== "..").join("/");
    const ends = (path: string) => path === tail || path.endsWith(`/${tail}`);
    return this.pick(alike.filter((e) => ends(fold(e.path)) || ends(fold(bare(e.path)))), from) ?? this.pick(this.byAlias.get(fold(wanted)) ?? [], from);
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
    report.add("link", "approximate", { reason: because(looked === null ? "bracket-link-unknown" : "bracket-link-several"), line, preserved: looked === null ? written : `${written}: ${looked.several.join(", ")}` });
    if (!namesFile(name)) count(false);
    return item.ordinary;
  }
  const target: Found = { ...looked.found, fragment: part };
  if (item.embed && target.kind === "attachment" && IMAGES.has(extension(target.path))) {
    const parts = words === "" ? [] : words.split("|");
    const sized = parts.length > 0 && /^\d+(?:x\d+)?$/.test(parts.at(-1)!.trim());
    const alt = (sized ? parts.slice(0, -1) : parts).join("|").trim();
    return [{ k: "image", src: target.path, alt, title: null, target, ...(sized ? { note: { reason: because("image-size") } } : {}) }];
  }
  const shown = target.kind === "page" ? target.title : target.name;
  const link: LinkRef = { href: target.kind === "page" ? name : target.path, title: null, target };
  if (item.embed && target.kind === "page") link.note = { reason: because("page-embedded") };
  else if (part === null && words !== "" && words !== shown) link.note = { reason: because("link-words-left-out"), preserved: words };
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

/** A table cell holding only `[[Name]]`: the words it shows, or null for any other cell. */
export function bracketedCell(cell: string): string | null {
  if (!cell.startsWith("[[") || !cell.endsWith("]]")) return null;
  const inner = cell.slice(2, -2);
  if (/[[\]\r\n]/.test(inner)) return null;
  const bar = inner.indexOf("|");
  const words = bar === -1 ? "" : inner.slice(bar + 1).trim();
  if (words !== "") return words;
  const name = (bar === -1 ? inner : inner.slice(0, bar)).trim();
  const hash = name.indexOf("#");
  const page = bare(basename(hash > 0 ? name.slice(0, hash).trim() : name));
  return page === "" ? null : page;
}
