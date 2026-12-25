import { parseDoc } from "@workspace/editor";
import { Property } from "@workspace/schema";
import { Names, reportUnread, settleBrackets, type CountLink } from "./brackets.ts";
import { DocBuilder, safeHref, type LinkTarget } from "./build.ts";
import { LIMITS } from "./limits.ts";
import { basename, dirname, extension, normalizeImportPath, stem } from "./paths.ts";
import type { ParseRunner, PoolOptions } from "./workers.ts";
import { because, type Reason } from "./reasons.ts";
import { compareItems, Reporter } from "./report.ts";
import { clean, compareBytes, decodeText, idOf, sha256 } from "./text.ts";
import type { JobResult } from "./worker/handler.ts";
import type { Block, Format, FrontMatterValue, ImportAttachment, ImportBundle, ImportDatabase, ImportInput, ImportPage, InputFile, ParsedFile, ParsedPage, ProseMirrorJson, ReportItem } from "./types.ts";

/** Bumped whenever a mapping changes, so a later re-import knows the output may differ. */
export const READER_VERSION = "5";

const INDEX_NAMES = ["index.md", "index.markdown", "index.html", "index.htm", "readme.md", "readme.markdown"];

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const formatOf = (path: string): Format | null => {
  const ext = extension(path);
  if (ext === "md" || ext === "markdown") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "csv" || ext === "tsv") return "csv";
  return null;
};

/** The most a page or table of each format may be; past it the file is dropped, so it needn't be read at all. */
export const formatBytes = (format: Format): number => (format === "markdown" ? LIMITS.markdownBytes : format === "html" ? LIMITS.htmlBytes : LIMITS.csvBytes);

/**
 * `bytes` is empty and `read` false for a file counted by size only: an attachment, or a page or table over its format's
 * limit, which a host needn't read (gather.ts). `size` is the file's size either way.
 */
type Entry = { raw: string; path: string; idParts: string[]; bytes: Uint8Array; size: number; read: boolean; format: Format | null; hash: string };
const sizeOf = (file: InputFile): number => (file.bytes === undefined ? file.size : file.bytes.length);
const NOT_READ = new Uint8Array(0);

/** Paths are validated, and anything refused is reported. Exact duplicates are all refused, so order can't matter. */
function admit(input: ImportInput, report: Reporter[], totalBytes: number): Entry[] {
  const fileReport = (file: string) => {
    const r = new Reporter(clean(file));
    report.push(r);
    return r;
  };
  const counts = new Map<string, number>();
  for (const f of input) counts.set(f.path, (counts.get(f.path) ?? 0) + 1);
  const sorted = [...input].sort((a, b) => cmp(a.path, b.path) || sizeOf(a) - sizeOf(b) || compareBytes(a.bytes ?? NOT_READ, b.bytes ?? NOT_READ));
  const entries: Entry[] = [];
  let total = 0;
  const seen = new Map<string, number>();
  const folderNames = new Set<string>();
  for (const file of sorted) {
    if ((counts.get(file.path) ?? 0) > 1) {
      fileReport(file.path).add("path", "skipped", { reason: because("path-duplicate") });
      continue;
    }
    const normal = normalizeImportPath(file.path);
    if (!normal.ok) {
      fileReport(file.path).add("path", "skipped", { reason: normal.reason });
      continue;
    }
    const segments = normal.path.split("/");
    if (normal.path.length > LIMITS.pathChars || segments.length > LIMITS.pathSegments) {
      fileReport(file.path.slice(0, 200)).add("path", "skipped", { reason: because("path-too-long") });
      continue;
    }
    const format = formatOf(normal.path);
    const newFolders = format === null ? [] : segments.slice(0, -1).map((_, i) => segments.slice(0, i + 1).join("/")).filter((d) => !folderNames.has(d));
    if (folderNames.size + newFolders.length > LIMITS.folders) {
      fileReport(normal.path).add("path", "skipped", { reason: because("import-too-many-folders") });
      continue;
    }
    const size = sizeOf(file);
    // A page or table the host didn't read is one it stopped reading at its size limit, unless it's over its format's
    // limit, which is dropped below just as if it had been read.
    if (entries.length >= LIMITS.files || total + size > totalBytes || (file.bytes === undefined && format !== null && size <= formatBytes(format))) {
      fileReport(normal.path).add("file", "skipped", { reason: because("import-too-large") });
      continue;
    }
    for (const d of newFolders) folderNames.add(d);
    total += size;
    seen.set(normal.path, (seen.get(normal.path) ?? 0) + 1);
    entries.push({ raw: file.path, path: normal.path, idParts: ["file", normal.path], bytes: file.bytes ?? NOT_READ, size, read: file.bytes !== undefined, format, hash: file.bytes === undefined ? "" : sha256(file.bytes) });
  }
  for (const entry of entries) {
    if ((seen.get(entry.path) ?? 0) > 1) {
      // A file already at its normal name keeps its id, so adding a colliding file later doesn't change it.
      if (entry.raw !== entry.path) entry.idParts = ["raw", entry.raw];
      fileReport(entry.path).add("path", "approximate", { reason: because("path-same-after-normalizing") });
    }
  }
  const lower = new Map<string, number>();
  for (const entry of entries) lower.set(entry.path.toLowerCase(), (lower.get(entry.path.toLowerCase()) ?? 0) + 1);
  for (const entry of entries) {
    if ((lower.get(entry.path.toLowerCase()) ?? 0) > 1 && (seen.get(entry.path) ?? 0) === 1) {
      fileReport(entry.path).add("path", "approximate", { reason: because("path-same-but-case") });
    }
  }
  return entries;
}

function fallbackPage(entry: Entry, cause: Reason, keepSource = true): ParsedFile | null {
  const report = new Reporter(entry.path);
  if (!keepSource || entry.size > LIMITS.fallbackBytes) {
    report.add("file", "skipped", { reason: because("file-dropped", { cause: cause.text }) });
    return { kind: "page", path: entry.path, title: clean(stem(entry.path)), properties: Object.create(null), blocks: [], report: report.toItems() };
  }
  report.add("file", "failed", { reason: because("file-kept-as-text", { cause: cause.text }) });
  const blocks: Block[] = [{ k: "code", language: null, text: decodeText(entry.bytes).text }];
  return { kind: "page", path: entry.path, title: clean(stem(entry.path)), properties: Object.create(null), blocks, report: report.toItems() };
}

const overLimit = (entry: Entry): Reason | null =>
  entry.format !== null && entry.size > formatBytes(entry.format) ? because("file-too-large", { bytes: formatBytes(entry.format) }) : null;

type ParseSettings = { workers: number; outputBytes: number; onParse: ((path: string) => void) | undefined; pool: { deadlineMs?: number; memoryMb?: number } };

async function parseAll(host: ImportHost, entries: readonly Entry[], { workers, outputBytes, onParse, pool: poolOptions }: ParseSettings): Promise<Map<Entry, ParsedFile>> {
  const parsed = new Map<Entry, ParsedFile>();
  const jobs = entries.filter((e) => e.format !== null);
  const toRun: Entry[] = [];
  for (const entry of jobs) {
    const limit = overLimit(entry);
    if (limit) parsed.set(entry, fallbackPage(entry, limit)!);
    else toRun.push(entry);
  }
  if (toRun.length === 0) return parsed;
  const pool = host.pool({ size: workers, ...poolOptions });
  // Results are admitted strictly in path order, so the output budget can't depend on which worker finished first.
  const results: (JobResult | undefined)[] = new Array(toRun.length);
  let nextJob = 0;
  let nextAdmit = 0;
  let held = 0;
  let buffered = 0;
  let exhausted = false;
  let wake: (() => void) | null = null;
  const admitReady = () => {
    while (nextAdmit < toRun.length && results[nextAdmit]) {
      const entry = toRun[nextAdmit]!;
      const result = results[nextAdmit]!;
      results[nextAdmit] = undefined;
      const cost = result.ok ? result.cost : Math.min(entry.bytes.length, LIMITS.fallbackBytes) * 2;
      buffered -= result.ok ? result.cost : 0;
      if (exhausted || held + cost > outputBytes) {
        exhausted = true;
        parsed.set(entry, fallbackPage(entry, because("import-output-too-large"), false)!);
      } else {
        held += cost;
        parsed.set(entry, result.ok ? result.file : fallbackPage(entry, result.reason)!);
      }
      nextAdmit++;
    }
    wake?.();
    wake = null;
  };
  const runner = async () => {
    while (nextJob < toRun.length && !exhausted) {
      // Don't let finished work pile up behind one slow file.
      if (buffered > outputBytes && nextJob > nextAdmit) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      const index = nextJob++;
      const entry = toRun[index]!;
      onParse?.(entry.path);
      const result = await pool.run({ path: entry.path, format: entry.format as Format, bytes: entry.bytes });
      if (result.ok) buffered += result.cost;
      results[index] = result;
      admitReady();
    }
    wake?.();
    wake = null;
  };
  try {
    await Promise.all(Array.from({ length: workers }, runner));
  } finally {
    await pool.close();
  }
  for (const entry of toRun) if (!parsed.has(entry)) parsed.set(entry, fallbackPage(entry, because("import-output-too-large"), false)!);
  return parsed;
}

/** Resolve a relative link against a file's folder. A target outside the import root doesn't resolve. */
export function resolveRelative(from: string, href: string): { path: string; fragment: string | null } | null {
  const hash = href.indexOf("#");
  let target = hash === -1 ? href : href.slice(0, hash);
  const query = target.indexOf("?");
  const suffix = `${query === -1 ? "" : target.slice(query)}${hash === -1 ? "" : href.slice(hash)}`;
  const fragment = suffix === "" ? null : suffix;
  if (query !== -1) target = target.slice(0, query);
  if (target === "") return null;
  try {
    target = decodeURIComponent(target);
  } catch {
    // keep the literal text: it may contain a real percent sign
  }
  target = target.replaceAll("\\", "/");
  if (target.startsWith("/")) return null;
  const parts = dirname(from) === "" ? [] : dirname(from).split("/");
  for (const segment of target.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  if (parts.length === 0) return null;
  const normal = normalizeImportPath(parts.join("/"));
  return normal.ok ? { path: normal.path, fragment } : null;
}

export type ImportOptions = {
  workers?: number;
  deadlineMs?: number;
  memoryMb?: number;
  /** A host's size profile (import-check plan, section 3) may lower these; they can't go above LIMITS. */
  totalBytes?: number;
  outputBytes?: number;
  /** Files the host refused before the import saw them (an encrypted ZIP entry, say), reported as not read. */
  refused?: readonly Refused[];
  /** Called as each page or table starts parsing, so a host can record where a crash happened. */
  onParse?: (path: string) => void;
};
export type Refused = { path: string; reason: Reason };

/**
 * Where parsing runs: Node's worker threads (`./node.ts`) or a browser's Web Workers (`./browser.ts`). `memoryMb` is
 * a limit only a host that can enforce it applies.
 */
export type ImportHost = { pool(options: PoolOptions & { memoryMb?: number }): ParseRunner };

/** Files in, intermediate form and report out (design sections 3 and 4), on a host. Never touches the network. */
export async function importWith(host: ImportHost, input: ImportInput, options: ImportOptions = {}): Promise<ImportBundle> {
  const reports: Reporter[] = [];
  for (const { path, reason } of options.refused ?? []) {
    const r = new Reporter(clean(path));
    r.add("file", "skipped", { reason });
    reports.push(r);
  }
  const entries = admit(input, reports, Math.min(options.totalBytes ?? LIMITS.totalBytes, LIMITS.totalBytes));
  const parsed = await parseAll(host, entries, {
    workers: options.workers ?? 2,
    outputBytes: Math.min(options.outputBytes ?? LIMITS.importOutputCost, LIMITS.importOutputCost),
    onParse: options.onParse,
    pool: {
      ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
      ...(options.memoryMb === undefined ? {} : { memoryMb: options.memoryMb }),
    },
  });

  // Attachments
  const attachments: ImportAttachment[] = [];
  const attachmentByPath = new Map<string, ImportAttachment>();
  for (const entry of entries) {
    if (entry.format !== null) continue;
    const a: ImportAttachment = { id: idOf("att", ...entry.idParts), path: entry.path, bytes: entry.size, contentHash: entry.read ? entry.hash : null };
    attachments.push(a);
    if (!attachmentByPath.has(entry.path)) attachmentByPath.set(entry.path, a);
  }

  // The page tree: folders that hold pages or databases, and the file (if any) that supplies each one's content.
  const content = entries.filter((e) => e.format !== null);
  const folders = new Set<string>();
  for (const entry of content) {
    for (let dir = dirname(entry.path); dir !== ""; dir = dirname(dir)) folders.add(dir);
  }
  const folderIndex = new Map<string, Entry>();
  for (const dir of folders) {
    const here = content.filter((e) => dirname(e.path) === dir && e.format !== "csv");
    for (const name of INDEX_NAMES) {
      const match = here.filter((e) => basename(e.path).toLowerCase() === name).sort((a, b) => cmp(a.raw, b.raw))[0];
      if (match) {
        folderIndex.set(dir, match);
        break;
      }
    }
  }
  const indexEntries = new Set(folderIndex.values());
  const folderId = (dir: string) => idOf("page", "folder", dir);
  const parentOf = (path: string, isIndex: boolean): string | null => {
    const own = dirname(path);
    if (!isIndex) return own === "" ? null : folderId(own);
    const up = dirname(own);
    return up === "" ? null : folderId(up);
  };
  const pageIdOf = (entry: Entry) => (indexEntries.has(entry) ? folderId(dirname(entry.path)) : idOf("page", ...entry.idParts));

  // Databases are admitted first: a link must never point at one that was then skipped.
  const admittedDatabases = new Set<Entry>();
  let importCells = 0;
  for (const entry of content) {
    const file = parsed.get(entry)!;
    if (file.kind !== "database") continue;
    const cells = file.rows.length * file.columns.length;
    if (importCells + cells <= LIMITS.importCells) {
      importCells += cells;
      admittedDatabases.add(entry);
    }
  }

  // Everything a link can point to, known before any document is built.
  const linkable = new Map<string, { id: string; title: string }>();
  for (const dir of folders) linkable.set(dir, { id: folderId(dir), title: basename(dir) });
  for (const entry of content) {
    const file = parsed.get(entry)!;
    if (file.kind !== "page") continue;
    if (indexEntries.has(entry)) linkable.set(dirname(entry.path), { id: folderId(dirname(entry.path)), title: file.title });
    if (!linkable.has(entry.path) || indexEntries.has(entry)) linkable.set(entry.path, { id: pageIdOf(entry), title: file.title });
  }
  for (const entry of content) {
    const file = parsed.get(entry)!;
    if (file.kind === "database" && admittedDatabases.has(entry) && !linkable.has(entry.path)) linkable.set(entry.path, { id: idOf("db", ...entry.idParts), title: file.name });
  }

  const names = new Names();
  for (const dir of folders) if (!folderIndex.has(dir)) names.add(dir, "folder", { kind: "page", ...linkable.get(dir)!, fragment: null });
  for (const entry of content) {
    const file = parsed.get(entry)!;
    if (file.kind === "database" ? !admittedDatabases.has(entry) : false) continue;
    const target: LinkTarget = { kind: "page", id: file.kind === "page" ? pageIdOf(entry) : idOf("db", ...entry.idParts), title: file.kind === "page" ? file.title : file.name, fragment: null };
    names.add(entry.path, file.kind === "page" ? "page" : "table", target, file.kind === "page" ? file.properties : {});
    if (indexEntries.has(entry)) names.add(dirname(entry.path), "folder", target);
  }
  for (const a of attachmentByPath.values()) names.add(a.path, "file", { kind: "attachment", id: a.id, name: basename(a.path), size: a.bytes, path: a.path, fragment: null });
  const links = { working: 0, broken: 0 };
  const count: CountLink = (works) => void (works ? links.working++ : links.broken++);

  const resolverFor = (from: string) => (href: string): LinkTarget => {
    const trimmed = href.trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^[a-z]:[\\/]/i.test(trimmed)) {
      const safe = safeHref(trimmed);
      return safe ? { kind: "external", href: safe } : { kind: "unresolved", target: trimmed };
    }
    if (trimmed.startsWith("//") || trimmed.startsWith("#")) return { kind: "unresolved", target: trimmed };
    const relative = resolveRelative(from, trimmed);
    if (!relative) return { kind: "unresolved", target: trimmed };
    const page = linkable.get(relative.path);
    if (page) return { kind: "page", id: page.id, title: page.title, fragment: relative.fragment };
    const attachment = attachmentByPath.get(relative.path);
    if (attachment) return { kind: "attachment", id: attachment.id, name: basename(attachment.path), size: attachment.bytes, path: attachment.path, fragment: relative.fragment };
    return { kind: "unresolved", target: trimmed };
  };

  // Build
  const pages: ImportPage[] = [];
  const databases: ImportDatabase[] = [];
  for (const entry of content) {
    const file = parsed.get(entry)!;
    const report = new Reporter(entry.path);
    report.merge(file.report);
    reports.push(report);
    if (file.kind === "database") {
      if (!admittedDatabases.has(entry)) {
        report.add("file", "skipped", { reason: because("import-too-many-cells") });
        continue;
      }
      for (const column of file.columns) Property.parse(column.property);
      const body = { name: file.name, columns: file.columns, rows: file.rows };
      databases.push({ id: idOf("db", ...entry.idParts), path: entry.path, parentId: parentOf(entry.path, false), name: file.name, sourceHash: entry.hash, outputHash: sha256(JSON.stringify(body)), columns: file.columns, rows: file.rows });
      continue;
    }
    pages.push(buildPage(entry, file, pageIdOf(entry), parentOf(entry.path, indexEntries.has(entry)), resolverFor(entry.path), report, names, count));
    parsed.delete(entry); // its reader output is no longer needed
  }
  for (const dir of folders) {
    if (folderIndex.has(dir)) continue;
    const up = dirname(dir);
    const doc = parseDoc({ type: "doc", content: [{ type: "paragraph" }] }).toJSON();
    const body = { title: basename(dir), doc };
    pages.push({ id: folderId(dir), path: dir, parentId: up === "" ? null : folderId(up), title: basename(dir), properties: Object.create(null), doc, sourceHash: null, outputHash: sha256(JSON.stringify(body)) });
    const r = new Reporter(dir);
    r.add("folder", "exact");
    reports.push(r);
  }

  // A file only comes along with a page that shows it; the rest are left out (apps/server's planImport).
  const shown = new Set<string>();
  for (const page of pages) attachmentsIn(page.doc, shown);
  for (const a of attachments) {
    const r = new Reporter(a.path);
    if (shown.has(a.id)) r.add("attachment", "exact");
    else r.add("attachment", "skipped", { reason: because("attachment-unused") });
    reports.push(r);
  }

  const order = (a: { path: string; id: string }, b: { path: string; id: string }) => cmp(a.path, b.path) || cmp(a.id, b.id);
  const depthOf = new Map<string, number>();
  const byId = new Map(pages.map((p) => [p.id, p]));
  const depth = (page: ImportPage): number => {
    const known = depthOf.get(page.id);
    if (known !== undefined) return known;
    let value = 0;
    for (let at = page.parentId === null ? undefined : byId.get(page.parentId); at; at = at.parentId === null ? undefined : byId.get(at.parentId)) value++;
    depthOf.set(page.id, value);
    return value;
  };
  pages.sort((a, b) => depth(a) - depth(b) || order(a, b));
  databases.sort(order);
  attachments.sort(order);
  const items: ReportItem[] = reports.flatMap((r) => r.toItems()).sort(compareItems);
  // Links the readers couldn't read don't work either.
  for (const item of items) if (item.code === "bracket-link-not-read") links.broken += item.count;
  return { readerVersion: READER_VERSION, pages, databases, attachments, report: { items, links } };
}

/** The attachments a document shows, added to `out`. A document's depth is limited, so this may recurse. */
function attachmentsIn(node: ProseMirrorJson, out: Set<string>): void {
  const id = node.attrs?.["attachmentId"];
  if (typeof id === "string") out.add(id);
  for (const child of node.content ?? []) attachmentsIn(child, out);
}

/** Crossing a worker boundary gives objects a normal prototype again; keys like __proto__ must stay plain data. */
function nullPrototype(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(nullPrototype);
  if (value === null || typeof value !== "object") return value;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value)) out[key] = nullPrototype((value as Record<string, unknown>)[key]);
  return out;
}

function buildPage(entry: Entry, file: ParsedPage, id: string, parentId: string | null, resolve: (href: string) => LinkTarget, report: Reporter, names: Names, count: CountLink): ImportPage {
  let doc;
  try {
    // Kept apart until the page is made: one that can't be made has no links that work.
    const made = new Reporter(entry.path);
    const counted: boolean[] = [];
    const note: CountLink = (works) => void counted.push(works);
    reportUnread({ format: entry.format, blocks: file.blocks, properties: file.properties }, made);
    const built = new DocBuilder({ pageId: id, resolve, report: made, count: note }).build(settleBrackets(file.blocks, names, entry.path, made, note));
    doc = parseDoc(built).toJSON();
    report.merge(made.toItems());
    counted.forEach(count);
  } catch (error) {
    report.add("file", "failed", { reason: because("page-build-failed", { message: (error as Error).message }) });
    const source = clean(decodeText(entry.bytes).text);
    const fallback = { type: "doc", content: [{ type: "code", attrs: { id: idOf("b", id, "0") }, ...(source ? { content: [{ type: "text", text: source }] } : {}) }] };
    doc = parseDoc(fallback).toJSON();
  }
  const properties = nullPrototype(file.properties) as Record<string, FrontMatterValue>;
  const body = { title: file.title, parentId, properties, doc };
  return { id, path: entry.path, parentId, title: file.title, properties, doc, sourceHash: entry.hash, outputHash: sha256(JSON.stringify(body)) };
}
