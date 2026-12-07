import { because, type Reason } from "../reasons.ts";
import { isAlias, isMap, isScalar, isSeq, parseDocument, visit, type Document, type Node, type Scalar } from "yaml";
import { LIMITS } from "../limits.ts";
import type { Reporter } from "../report.ts";
import { clean } from "../text.ts";
import type { FrontMatterValue, JsonValue } from "../types.ts";

/**
 * YAML front matter (design section 9). Parsed to a Document so each scalar keeps its source text: a value
 * that wouldn't survive as a number (ZIP code, version, big integer) stays a string.
 */

export type FrontMatter =
  | { kind: "properties"; properties: Record<string, FrontMatterValue> }
  | { kind: "body"; text: string }
  | { kind: "invalid"; text: string; reason: string };

const MAX_NODES = 100_000;
const MAX_DEPTH = 64;

class TooLarge extends Error {}
/**
 * What a document may still produce. `aliases` caches each alias's target: the yaml library's `Alias.resolve(doc)`
 * walks the whole document on every call, so an alias bomb would otherwise cost its budget times the document's size.
 */
type Budget = { left: number; chars: number; aliases: Map<unknown, unknown> };

const CORE_TAGS = new Set(["tag:yaml.org,2002:str", "tag:yaml.org,2002:int", "tag:yaml.org,2002:float", "tag:yaml.org,2002:bool", "tag:yaml.org,2002:null", "tag:yaml.org,2002:map", "tag:yaml.org,2002:seq"]);

function scalarValue(node: Scalar, report: Reporter): JsonValue {
  const source = typeof node.source === "string" ? node.source : null;
  if (node.tag && !CORE_TAGS.has(node.tag)) {
    report.add("yaml-tag", "approximate", { reason: because("yaml-tag", { tag: String(node.tag) }) });
    return clean(source ?? String(node.value));
  }
  const value = node.value;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return clean(value);
  if (typeof value === "number") {
    if (Number.isFinite(value) && source !== null && String(value) === source) return value;
    return clean(source ?? String(value));
  }
  report.add("yaml-value", "approximate", { reason: because("yaml-value-text") });
  return clean(source ?? String(value));
}

function convert(node: unknown, doc: Document, report: Reporter, budget: Budget, depth: number): JsonValue {
  if (--budget.left < 0 || depth > MAX_DEPTH) throw new TooLarge();
  if (node === null || node === undefined) return null;
  if (isAlias(node)) {
    if (!budget.aliases.has(node)) budget.aliases.set(node, node.resolve(doc));
    return convert(budget.aliases.get(node), doc, report, budget, depth + 1);
  }
  if (isScalar(node)) {
    const value = scalarValue(node, report);
    // Aliases repeat strings without repeating their bytes, so count what comes out.
    if (typeof value === "string" && (budget.chars -= value.length) < 0) throw new TooLarge();
    return value;
  }
  if (isSeq(node)) return node.items.map((item) => convert(item, doc, report, budget, depth + 1));
  if (isMap(node)) {
    const out = Object.create(null) as { [key: string]: JsonValue };
    for (const pair of node.items) {
      const key = keyOf(pair.key);
      if (key === null) {
        report.add("yaml-key", "skipped", { reason: because("yaml-key-not-scalar") });
      } else if (Object.hasOwn(out, key)) {
        report.add("yaml-key", "skipped", { reason: because("yaml-key-collision"), preserved: key });
      } else {
        out[key] = convert(pair.value, doc, report, budget, depth + 1);
      }
    }
    return out;
  }
  report.add("yaml-value", "skipped", { reason: because("yaml-value-unsupported") });
  return null;
}

const keyOf = (key: unknown): string | null => {
  if (!isScalar(key)) return typeof key === "string" ? clean(key) : null;
  return clean(typeof key.source === "string" ? key.source : String(key.value));
};

function reportComments(doc: Document, report: Reporter): void {
  const note = (comment: string | null | undefined) => {
    if (comment) report.add("yaml-comment", "approximate", { reason: because("yaml-comment"), preserved: comment.trim() });
  };
  note(doc.commentBefore);
  note(doc.comment);
  visit(doc, (_key, node) => {
    if (node === null || typeof node !== "object") return;
    const n = node as Node & { commentBefore?: string | null; comment?: string | null };
    note(n.commentBefore);
    note(n.comment);
  });
}

export function readFrontMatter(raw: string, report: Reporter): FrontMatter {
  let doc: Document;
  try {
    doc = parseDocument(raw, { schema: "core", uniqueKeys: true, prettyErrors: false }) as Document;
  } catch (error) {
    return { kind: "invalid", text: raw, reason: (error as Error).message };
  }
  if (doc.errors.length > 0) return { kind: "invalid", text: raw, reason: doc.errors[0]!.message };
  const contents = doc.contents;
  if (contents === null) {
    // Only comments: in Markdown those lines may be real headings ("---", "# Title", "---").
    if (raw.trim() !== "") return { kind: "body", text: raw };
    return { kind: "properties", properties: Object.create(null) as Record<string, FrontMatterValue> };
  }
  if (!isMap(contents)) return { kind: "body", text: raw };
  reportComments(doc, report);
  const properties = Object.create(null) as Record<string, FrontMatterValue>;
  const budget: Budget = { left: MAX_NODES, chars: LIMITS.expandedChars, aliases: new Map() };
  try {
    for (const pair of contents.items) {
      const key = keyOf(pair.key);
      if (key === null) {
        report.add("yaml-key", "skipped", { reason: because("yaml-key-not-scalar") });
      } else if (Object.hasOwn(properties, key)) {
        report.add("yaml-key", "skipped", { reason: because("yaml-key-collision"), preserved: key });
      } else {
        const value = convert(pair.value, doc, report, budget, 0);
        const source = isScalar(pair.value) && typeof pair.value.source === "string" ? clean(pair.value.source) : null;
        properties[key] = { value, raw: source };
      }
    }
  } catch (error) {
    if (error instanceof TooLarge) return { kind: "invalid", text: raw, reason: "front matter too large or too deep" };
    throw error;
  }
  return { kind: "properties", properties };
}
