import type { ExportComment, ExportPage, ExportThread } from "@workspace/export/workspace";
import type { View } from "@workspace/schema";
import type { ReadWorkspace } from "../ours/read.ts";
import { remapWorkspace } from "../ours/remap.ts";
import type { ReportItem } from "../types.ts";

/**
 * The fidelity of our own format (docs/design/workspace-export.md, "Fidelity"): two exports of the same workspace,
 * before and after a round trip, compared construct by construct. The second's ids are new, so its pages are matched
 * to the first's by where they are (their section, then their place among their siblings, all the way up), files by
 * their page and name, and properties by their database and position. The first is then moved to the second's ids
 * with the importer's own `remapWorkspace`, so every reference is read the way an import reads it, and compared:
 * views by position, threads by their block and range.
 *
 * Each construct is exact when the second has it as the first did, otherwise failed. The scores weigh them as the
 * proposal says (scores.ts, `weightOf`).
 */

export type CompareOptions = {
  /** What a comment of the first reads as in the second: an import puts a line naming its author first. */
  readonly comment?: (c: ExportComment) => unknown;
  /** Who a person of the first is in the second; by default, the same person. */
  readonly person?: (id: string) => string | null;
};

const FILE = "workspace.yaml";
type Json = unknown;

/** Each page's place: its section, then its rank among its siblings by sort key, from the top down. */
function places(pages: readonly ExportPage[]): Map<string, string> {
  const ids = new Set(pages.map((p) => p.id));
  const children = new Map<string, ExportPage[]>();
  const keyOf = (p: ExportPage) => (p.parentId !== null && ids.has(p.parentId) ? p.parentId : p.private ? "\u0000private" : "\u0000workspace");
  for (const p of pages) children.set(keyOf(p), [...(children.get(keyOf(p)) ?? []), p]);
  const out = new Map<string, string>();
  const visit = (parent: string, prefix: string) => {
    const list = [...(children.get(parent) ?? [])].sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1));
    list.forEach((p, i) => {
      const place = `${prefix}/${i}`;
      out.set(p.id, place);
      visit(p.id, place);
    });
  };
  visit("\u0000workspace", "w");
  visit("\u0000private", "p");
  return out;
}

const equal = (a: Json, b: Json): boolean => canonical(a) === canonical(b);
function canonical(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    return `{${Object.keys(v)
      .filter((k) => (v as Record<string, Json>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, Json>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** A node with neighbouring text of the same marks as one text, as ProseMirror keeps it, and empty text left out. */
function merged(n: Json): Json {
  if (n === null || typeof n !== "object" || Array.isArray(n)) return n;
  const node = n as { content?: Json[] };
  if (node.content === undefined) return n;
  const content: Json[] = [];
  for (const child of node.content.map(merged)) {
    const c = child as { type?: unknown; text?: unknown; marks?: unknown };
    const last = content.at(-1) as { type?: unknown; text?: unknown; marks?: unknown } | undefined;
    if (c.type === "text" && c.text === "") continue;
    if (c.type === "text" && last?.type === "text" && equal(last.marks ?? [], c.marks ?? [])) content[content.length - 1] = { ...last, text: `${String(last.text)}${String(c.text)}` };
    else content.push(child);
  }
  return { ...node, content };
}

/** Every block with an id in a body, by id; a block whose id repeats is counted once, as the first. */
function blocks(doc: Json): Map<string, Record<string, Json>> {
  const out = new Map<string, Record<string, Json>>();
  const walk = (n: Json) => {
    if (n === null || typeof n !== "object") return;
    const node = n as { attrs?: { id?: unknown }; content?: Json[] };
    if (typeof node.attrs?.id === "string" && !out.has(node.attrs.id)) out.set(node.attrs.id, node as Record<string, Json>);
    for (const c of node.content ?? []) walk(c);
  };
  walk(doc);
  return out;
}

export function compareExports(a: ReadWorkspace, b: ReadWorkspace, options: CompareOptions = {}): ReportItem[] {
  const counts = new Map<string, { exact: number; failed: number }>();
  const count = (construct: string, ok: boolean) => {
    const c = counts.get(construct) ?? { exact: 0, failed: 0 };
    if (ok) c.exact += 1;
    else c.failed += 1;
    counts.set(construct, c);
  };

  // Matching: pages by place, files by page and name, properties by database and position.
  const pageMap = new Map<string, string>();
  const bByPlace = new Map([...places(b.pages)].map(([id, place]) => [place, id]));
  for (const [id, place] of places(a.pages)) {
    const other = bByPlace.get(place);
    if (other !== undefined) pageMap.set(id, other);
  }
  const fileMap = new Map<string, string>();
  const taken = new Set<string>();
  for (const f of a.files) {
    const g = b.files.find((x) => !taken.has(x.attachment.id) && x.attachment.pageId === pageMap.get(f.attachment.pageId) && x.attachment.name === f.attachment.name);
    if (g === undefined) continue;
    fileMap.set(f.attachment.id, g.attachment.id);
    taken.add(g.attachment.id);
  }
  const byPosition = <T extends { position: string }>(list: readonly T[]): T[] => [...list].sort((x, y) => (x.position < y.position ? -1 : x.position > y.position ? 1 : 0));
  const propMap = new Map<string, string>();
  const bDatabases = new Map(b.databases.map((d) => [d.id, d]));
  for (const d of a.databases) {
    const theirs = byPosition(bDatabases.get(pageMap.get(d.id) ?? "")?.properties ?? []);
    byPosition(d.properties).forEach((p, i) => {
      const q = theirs[i];
      if (q !== undefined) propMap.set(p.property.id, q.property.id);
    });
  }
  // Anything unmatched gets an id the second can't have, so it compares as missing.
  const mine = remapWorkspace(a, {
    newId: (kind, id) => (kind === "page" ? pageMap.get(id) : kind === "property" ? propMap.get(id) : kind === "attachment" ? fileMap.get(id) : undefined) ?? `unmatched_${id}`,
    person: options.person ?? ((id) => id),
  });

  // Pages.
  const bPages = new Map(b.pages.map((p) => [p.id, p]));
  for (const p of mine.pages) {
    const q = bPages.get(p.id);
    // Its place is how it was matched; when it was made or changed is the import's, not the page's.
    const own = (x: ExportPage) => ({ ...x, sortKey: undefined, createdAt: undefined, updatedAt: undefined });
    count(p.kind, q !== undefined && equal(own(p), own(q)));
  }

  // Files.
  const bFiles = new Map(b.files.map((f) => [f.attachment.id, f.attachment]));
  for (const f of mine.files) count("attachment", equal(f.attachment, bFiles.get(f.attachment.id) ?? null));

  // Bodies, block by block.
  for (const p of mine.pages) {
    const theirs = blocks(b.bodies.get(p.id) ?? null);
    for (const [id, node] of blocks(mine.bodies.get(p.id) ?? null)) count(String(node["type"]), equal(merged(node), merged(theirs.get(id) ?? null)));
  }

  // Databases: each property with its cells, its formula and its edges; each view.
  for (const d of mine.databases) {
    const e = bDatabases.get(d.id);
    const theirProps = new Map((e?.properties ?? []).map((p) => [p.property.id, p.property]));
    const theirRows = new Map((e?.rows ?? []).map((r) => [r.id, r]));
    for (const { property } of d.properties) {
      const id = property.id;
      let ok = equal(property, theirProps.get(id) ?? null);
      for (const row of d.rows) ok &&= equal(row.cells[id] ?? null, theirRows.get(row.id)?.cells[id] ?? (theirRows.has(row.id) ? null : "missing row"));
      if (property.type === "formula") ok &&= equal(d.formulas.find((x) => x.propertyId === id) ?? null, e?.formulas.find((x) => x.propertyId === id) ?? null);
      if (property.type === "relation") {
        const edges = (list: readonly { propertyId: string; fromRow: string; toRow: string }[]) => list.filter((x) => x.propertyId === id).map((x) => `${x.fromRow}>${x.toRow}`).sort();
        ok &&= equal(edges(d.edges), edges(e?.edges ?? []));
      }
      count(property.type === "relation" || property.type === "rollup" || property.type === "formula" ? property.type : `column:${property.type}`, ok);
    }
    const theirViews = byPosition(e?.views ?? []);
    byPosition(d.views).forEach((v, i) => count(`view:${v.view.type}`, equal(withoutId(v.view), theirViews[i] === undefined ? null : withoutId(theirViews[i].view))));
  }

  // Comments, thread by thread on the same block and range.
  const key = (t: ExportThread) => `${t.blockId}|${t.start}|${t.end}|${t.quote}`;
  const original = new Map([...a.threads.values()].flat().flatMap((t) => t.comments).map((c, i) => [i, c]));
  let n = 0;
  for (const [pageId, list] of mine.threads) {
    const theirs = b.threads.get(pageId) ?? [];
    for (const t of list) {
      const u = theirs.find((x) => key(x) === key(t));
      count("thread", u !== undefined && (u.resolvedAt === null) === (t.resolvedAt === null) && u.comments.length === t.comments.length);
      t.comments.forEach((c, i) => {
        const expected = options.comment === undefined ? c.body : options.comment({ ...c, authorId: original.get(n)!.authorId });
        n += 1;
        count("comment", equal(expected, u?.comments[i]?.body ?? null));
      });
    }
  }

  return [...counts].sort(([x], [y]) => (x < y ? -1 : 1)).flatMap(([construct, c]) => [
    ...(c.exact > 0 ? [{ file: FILE, construct, outcome: "exact" as const, count: c.exact, sampleLines: [] }] : []),
    ...(c.failed > 0 ? [{ file: FILE, construct, outcome: "failed" as const, count: c.failed, sampleLines: [] }] : []),
  ]);
}

/** A view's own id is its place's: what's compared is what it shows. */
const withoutId = (v: View): Json => ({ ...v, id: undefined });
