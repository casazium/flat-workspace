/**
 * Clean-room rule (CLAUDE.md): the product uses no Notion technology.
 *
 * - Dependencies: no package with "notion" in its name, in any package.json or the lockfile.
 * - API: no Notion API host or SDK scope in any file.
 * - Names: no "Notion" in product code (apps/, packages/). Marketing and docs/research may name it.
 */
export type Finding = { file: string; line: number; rule: "dependency" | "api" | "name"; text: string };

/** The API host and the official SDK scope. Links to Notion's docs or pricing pages in research are fine. */
const API = /api\.notion\.com|@notionhq\b/i;
const NAME = /notion/i;
const PRODUCT_CODE = /^(apps|packages)\//;
const MANIFEST = /(^|\/)(package\.json|pnpm-lock\.yaml)$/;
/** This tool must spell out what it looks for, in its source files only; its manifest is scanned like any other. */
const EXEMPT = /^tools\/clean-room\/src\//;

export function scanFile(file: string, content: string): Finding[] {
  if (EXEMPT.test(file)) return [];
  const findings: Finding[] = [];
  const manifest = MANIFEST.test(file);
  const product = PRODUCT_CODE.test(file);
  content.split("\n").forEach((text, i) => {
    const line = i + 1;
    if (API.test(text)) findings.push({ file, line, rule: "api", text: text.trim() });
    else if (manifest && NAME.test(text)) findings.push({ file, line, rule: "dependency", text: text.trim() });
    else if (product && NAME.test(text)) findings.push({ file, line, rule: "name", text: text.trim() });
  });
  // A file named after Notion in product code is a finding too.
  if (product && NAME.test(file)) findings.push({ file, line: 0, rule: "name", text: file });
  return findings;
}
