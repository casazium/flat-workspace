import { describe, expect, it } from "vitest";
import { check, refsIn, report, type Reader } from "./index.ts";

const FILE = ["import { it } from 'vitest';", "", 'it("works", () => {', "  expect(1).toBe(1);", "});", 'test.fixme("later", async () => {});', "it.each([1])('each %s', () => {});", "// it(\"commented\")", "submit(1);"].join("\n");
const reader: Reader = (path) => (path === "a/b.test.ts" ? FILE : null);
const list = (text: string) => refsIn("m.md", text);

describe("positive", () => {
  it("reads a file's citation and the ones after it on its line, and finds each at a test's start", () => {
    const refs = list("- `a/b.test.ts:3` one; `:6` two, and `:7` three.");
    expect(refs).toEqual([
      { list: "m.md", at: 1, file: "a/b.test.ts", line: 3 },
      { list: "m.md", at: 1, file: "a/b.test.ts", line: 6 },
      { list: "m.md", at: 1, file: "a/b.test.ts", line: 7 },
    ]);
    expect(check(refs, reader)).toEqual([]);
    expect(report(1, 3, [])).toEqual({ out: ["acceptance-refs: 1 lists, 3 citations, each at the start of a test."], err: [], code: 0 });
  });

  it("takes spec files and .tsx tests, and ignores code in backticks that isn't a test file", () => {
    expect(list("`e2e/x.spec.ts:1` `c.test.tsx:2` `src/app.ts:10` `pnpm test:5`").map((r) => r.file)).toEqual(["e2e/x.spec.ts", "c.test.tsx"]);
  });

  it("takes a `:N` after a file that isn't a test as that file's, not the test file's before it", () => {
    expect(list("`a.test.ts:1` `src/app.ts:10` `:12` `b.test.ts:3` `:4`").map((r) => `${r.file}:${r.line}`)).toEqual(["a.test.ts:1", "b.test.ts:3", "b.test.ts:4"]);
  });
});

describe("negative", () => {
  it("finds a line inside a test, a comment, a call that only ends in -it(, a missing file, a line past the end", () => {
    const problems = check(list("`a/b.test.ts:4` `:8` `:9` `:99` `gone.test.ts:1`"), reader);
    expect(problems.map((p) => p.reason)).toEqual([
      'no test starts there: "expect(1).toBe(1);"',
      'no test starts there: "// it(\\"commented\\")"',
      'no test starts there: "submit(1);"',
      "the file has 9 lines",
      "no such file",
    ]);
    const { err, code } = report(1, 5, problems);
    expect(code).toBe(1);
    expect(err[0]).toBe('m.md:1: a/b.test.ts:4 no test starts there: "expect(1).toBe(1);"');
    expect(err.at(-1)).toBe("acceptance-refs: 5 of 5 citations in 1 lists don't name the start of a test.");
  });

  it("reports a line number with no file before it on its line, even if an earlier line named one", () => {
    const refs = list("`a/b.test.ts:3`\nthen `:6`");
    expect(check(refs, reader)).toEqual([{ ref: { list: "m.md", at: 2, file: "", line: 6 }, reason: "names a line with no file before it on its line" }]);
    expect(report(1, 2, check(refs, reader)).err[0]).toBe("m.md:2: :6 names a line with no file before it on its line");
  });
});

describe("edge cases", () => {
  it("finds nothing in an empty list, and line 0 is past the start", () => {
    expect(list("")).toEqual([]);
    expect(check(list("`a/b.test.ts:0`"), reader)[0]!.reason).toBe("the file has 9 lines");
  });

  it("reads each file once however often it's cited, and a second file on a line takes over from the first", () => {
    let reads = 0;
    const counting: Reader = (p) => (reads++, reader(p));
    const refs = list("`a/b.test.ts:3` `:6` `x.test.ts:1` `:2`");
    expect(refs.map((r) => r.file)).toEqual(["a/b.test.ts", "a/b.test.ts", "x.test.ts", "x.test.ts"]);
    check(refs, counting);
    expect(reads).toBe(2);
  });

  it("takes a test whose call starts the line or follows a space or a bracket, not one inside a word", () => {
    const file = ["it('a', f)", "  test('b', f)", "[it('c', f)]", "submit('d')", "await it  ('e', f)"].join("\n");
    const problems = check(list("`f.test.ts:1` `:2` `:3` `:4` `:5`"), () => file);
    expect(problems.map((p) => p.ref.line)).toEqual([4]);
  });
});
