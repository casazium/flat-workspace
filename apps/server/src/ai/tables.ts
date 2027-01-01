/** The tables in a page's Markdown, as chat's checks read them (decision 0207). Everything here takes time in step with the text. */

/** A table row's cells, as written. */
export const cellsOf = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, "")
    .split(/(?<!\\)\|/);

/** The line under a table's headings. */
const underHeadings = (line: string): boolean => line.includes("|") && line.includes("-") && /^[\s|:-]+$/.test(line);

/** Each table as its first line and the one after its last, and the lines that are neither in a table nor in code. */
export function read(lines: readonly string[]): { tables: Array<{ start: number; end: number }>; others: number[] } {
  const tables: Array<{ start: number; end: number }> = [];
  const others: number[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // However far in: one in a list's item is set in with it.
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      if (mark?.startsWith(fence) === true && line.trim() === mark) fence = null;
      continue;
    }
    if (mark !== undefined) {
      fence = mark;
      continue;
    }
    // Set in by four, it is code.
    if (/^(?: {4}|\t)/.test(line)) continue;
    if (!line.includes("|") || !underHeadings(lines[i + 1] ?? "") || cellsOf(line).length !== cellsOf(lines[i + 1]!).length) {
      others.push(i);
      continue;
    }
    let end = i + 2;
    while (end < lines.length && lines[end]!.includes("|")) end++;
    tables.push({ start: i, end });
    i = end - 1;
  }
  return { tables, others };
}
