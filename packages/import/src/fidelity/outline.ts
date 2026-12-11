import type { ImportBundle, ProseMirrorJson } from "../types.ts";

/** A compact, readable form of a page, so golden expectations can be written and reviewed by hand. */

const MARK_WRAP: Record<string, [string, string]> = { bold: ["**", "**"], italic: ["_", "_"], underline: ["<u>", "</u>"], strike: ["~~", "~~"], inlineCode: ["`", "`"] };

function inline(nodes: readonly ProseMirrorJson[], names: ReadonlyMap<string, string>): string {
  return nodes
    .map((node) => {
      if (node.type === "hardBreak") return "⏎";
      if (node.type === "mention") return `@${names.get(String(node.attrs?.["targetId"])) ?? "?"}`;
      let text = node.text ?? "";
      for (const mark of node.marks ?? []) {
        if (mark.type === "link") text = `[${text}](${String(mark.attrs?.["href"])})`;
        else text = `${MARK_WRAP[mark.type]![0]}${text}${MARK_WRAP[mark.type]![1]}`;
      }
      return text;
    })
    .join("");
}

function lines(node: ProseMirrorJson, names: ReadonlyMap<string, string>, indent: string): string[] {
  const body = node.content ?? [];
  const nested = () => body.flatMap((c) => lines(c, names, `${indent}  `));
  const a = node.attrs ?? {};
  switch (node.type) {
    case "paragraph":
      return [`${indent}p ${inline(body, names)}`.trimEnd()];
    case "heading":
      return [`${indent}h${String(a["level"])} ${inline(body, names)}`.trimEnd()];
    case "code":
      return [`${indent}code[${String(a["language"] ?? "")}] ${(body[0]?.text ?? "").replaceAll("\n", "\\n")}`.trimEnd()];
    case "divider":
      return [`${indent}hr`];
    case "image":
      return [`${indent}image ${a["url"] ? String(a["url"]) : (names.get(String(a["attachmentId"])) ?? "?")} alt=${String(a["alt"] ?? "")}`.trimEnd()];
    case "file":
      return [`${indent}file ${String(a["name"])}`];
    case "pageLink":
      return [`${indent}pagelink ${names.get(String(a["pageId"])) ?? "?"}`];
    case "orderedList":
      return [`${indent}ol ${String(a["start"])}`, ...nested()];
    case "bulletList":
      return [`${indent}ul`, ...nested()];
    case "listItem":
      return [`${indent}li`, ...nested()];
    case "todo":
      return [`${indent}todo ${a["checked"] === true ? "x" : "_"}`, ...nested()];
    case "tableRow":
      return [`${indent}tr`, ...nested()];
    case "tableCell":
      return [`${indent}${a["header"] === true ? "th" : "td"}${a["align"] ? ` ${String(a["align"])}` : ""}`, ...nested()];
    case "callout":
      return [`${indent}callout${a["icon"] ? ` ${String(a["icon"])}` : ""}`, ...nested()];
    default:
      return [`${indent}${node.type}`, ...nested()];
  }
}

export function outlinePages(bundle: ImportBundle): Record<string, { title: string; parent: string | null; outline: string[] }> {
  const names = new Map<string, string>();
  for (const p of bundle.pages) names.set(p.id, p.path);
  for (const d of bundle.databases) names.set(d.id, d.path);
  for (const a of bundle.attachments) names.set(a.id, a.path);
  const out: Record<string, { title: string; parent: string | null; outline: string[] }> = {};
  for (const page of bundle.pages) {
    out[page.path] = {
      title: page.title,
      parent: page.parentId === null ? null : (names.get(page.parentId) ?? "?"),
      outline: (page.doc.content ?? []).flatMap((n) => lines(n, names, "")),
    };
  }
  return out;
}
