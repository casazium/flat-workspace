import { DocBuilder, safeHref, type LinkTarget } from "./build.ts";
import { Reporter } from "./report.ts";
import type { ParsedFile, ProseMirrorJson } from "./types.ts";

/** Build a parsed page on its own: external links resolve; anything relative is unresolved. */
export function buildPage(file: ParsedFile, report = new Reporter(file.path)): ProseMirrorJson {
  if (file.kind !== "page") throw new Error("not a page");
  const resolve = (href: string): LinkTarget => {
    const safe = safeHref(href);
    return safe ? { kind: "external", href: safe } : { kind: "unresolved", target: href };
  };
  return new DocBuilder({ pageId: "test", resolve, report }).build(file.blocks);
}
