/**
 * Holds the acceptance lists (`docs/design/*-acceptance.md`) to the tests they cite (M7 PR 7). A list names a test as
 * `` `path/to/file.test.ts:42` ``, and more in the same file as `` `:57` `` after it on the same line. Each must be a
 * line where a test starts, `it(` or `test(` (or `it.each(`, `test.fixme(`…), so a test that moved or went is found
 * when it happens, not when someone reads the list.
 */

/** One citation: the list, its line, and the file and line it names. */
export type Ref = { list: string; at: number; file: string; line: number };
export type Problem = { ref: Ref; reason: string };
/** Reads a repository file, or null when there is none. */
export type Reader = (path: string) => string | null;

const CITE = /`([^`\s]*?)?:(\d+)`/g;
const TEST_START = /(^|[^\w.$])(it|test)(\.\w+)*\s*\(/;

/** The citations in one list. A `:N` with no file before it on its line is reported as a problem by `check`. */
export function refsIn(list: string, text: string): Ref[] {
  const refs: Ref[] = [];
  text.split("\n").forEach((content, index) => {
    let file: string | null = "";
    for (const match of content.matchAll(CITE)) {
      const path = match[1] ?? "";
      if (path !== "") {
        // A line of a file that isn't a test (`src/app.ts:10`) isn't checked, and a `:N` after it belongs to it, not to a test file before it.
        if (!/\.(test|spec)\.(ts|tsx)$/.test(path)) {
          file = null;
          continue;
        }
        file = path;
      }
      if (file === null) continue;
      refs.push({ list, at: index + 1, file, line: Number(match[2]) });
    }
  });
  return refs;
}

/** What's wrong with each citation that doesn't name the start of a test. */
export function check(refs: readonly Ref[], read: Reader): Problem[] {
  const problems: Problem[] = [];
  const files = new Map<string, string[] | null>();
  for (const ref of refs) {
    if (ref.file === "") {
      problems.push({ ref, reason: "names a line with no file before it on its line" });
      continue;
    }
    if (!files.has(ref.file)) files.set(ref.file, read(ref.file)?.split("\n") ?? null);
    const lines = files.get(ref.file)!;
    if (lines === null) problems.push({ ref, reason: "no such file" });
    else if (ref.line < 1 || ref.line > lines.length) problems.push({ ref, reason: `the file has ${lines.length} lines` });
    else if (/^\s*(\/\/|\/?\*)/.test(lines[ref.line - 1]!) || !TEST_START.test(lines[ref.line - 1]!)) problems.push({ ref, reason: `no test starts there: ${JSON.stringify(lines[ref.line - 1]!.trim().slice(0, 80))}` });
  }
  return problems;
}

/** The report and exit code for the lists checked. */
export function report(lists: number, refs: number, problems: readonly Problem[]): { out: string[]; err: string[]; code: number } {
  if (problems.length === 0) return { out: [`acceptance-refs: ${lists} lists, ${refs} citations, each at the start of a test.`], err: [], code: 0 };
  return {
    out: [],
    err: [
      ...problems.map((p) => `${p.ref.list}:${p.ref.at}: ${p.ref.file === "" ? "" : `${p.ref.file}`}:${p.ref.line} ${p.reason}`),
      `acceptance-refs: ${problems.length} of ${refs} citations in ${lists} lists don't name the start of a test.`,
    ],
    code: 1,
  };
}
