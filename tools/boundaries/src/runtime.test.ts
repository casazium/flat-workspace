import { describe, expect, it } from "vitest";
import { checkRepo, listRepoFiles, readerFor, report } from "./index.ts";
import { checkRuntime, installedFor, mightLoad, NOT_INSTALLED, packageOf, runtimeImports, TEST_CODE, TEST_ONLY } from "./runtime.ts";

const loads = (content: string, file = "apps/a/src/x.ts") => runtimeImports(file, content).map((i) => i.specifier);
const check = (files: Record<string, string>) => checkRuntime(Object.keys(files), (p) => files[p]);
const manifest = (fields: object) => JSON.stringify({ name: "@workspace/a", ...fields });

describe("positive", () => {
  it("passes this repository", { timeout: 60_000 }, () => {
    const { root, files } = listRepoFiles();
    expect(files).toContain("apps/server/src/imports/write.ts");
    expect(checkRuntime(files, readerFor(root))).toEqual([]);
  });

  it.each([
    ['import * as Y from "yjs";', ["yjs"]],
    ['import "yjs";', ["yjs"]],
    ['import {\n  a,\n  type B,\n} from "yjs";', ["yjs"]],
    ['export * from "yjs";', ["yjs"]],
    ['export { a } from "yjs";', ["yjs"]],
    ['const f = async () => await import("yjs");', ["yjs"]],
    ['const y = require("yjs"); require.resolve("a"); import.meta.resolve("b");', ["yjs", "a", "b"]],
    ["await import(`yjs`);", ["yjs"]],
  ])("finds what %j loads", (content, expected) => {
    expect(loads(content)).toEqual(expected);
  });

  it("allows a package's dependencies, its own name, its files, its # imports and Node's modules", () => {
    const code = 'import "yjs"; import "@s/b/sub"; import "opt"; import "peer"; import "@workspace/a/x"; import "./y.ts"; import "#hash"; import "node:fs"; import "path";';
    const pkg = manifest({ dependencies: { yjs: "1", "@s/b": "1" }, optionalDependencies: { opt: "1" }, peerDependencies: { peer: "1" } });
    expect(check({ "apps/a/src/x.ts": code, "apps/a/package.json": pkg })).toEqual([]);
  });

  it("lets tests, their helpers and benchmarks use development packages", () => {
    const pkg = manifest({ devDependencies: { "fast-check": "1" } });
    for (const file of ["x.test.ts", "x.test.tsx", "testing.ts", "database/testing.tsx", "rows/queue-testing.ts", "testkit.ts", "harness.ts", "fuzz.ts", "bench/bin.ts"]) {
      expect(check({ [`apps/a/src/${file}`]: 'import "fast-check"; import "./testing.ts";', "apps/a/package.json": pkg }), file).toEqual([]);
    }
  });
});

describe("negative", () => {
  it("flags what stopped staging's server: a module that ships, listed only for development", () => {
    const pkg = manifest({ devDependencies: { yjs: "1" } });
    expect(check({ "apps/a/src/imports/write.ts": 'import a from "node:fs";\nimport * as Y from "yjs";', "apps/a/package.json": pkg })).toEqual([
      { file: "apps/a/src/imports/write.ts", line: 2, specifier: "yjs", rule: "dependency", why: NOT_INSTALLED },
    ]);
  });

  it("flags a package listed nowhere, or only by another package", () => {
    const files = { "apps/a/src/x.ts": 'import "yjs";', "apps/a/package.json": manifest({}), "apps/b/package.json": manifest({ dependencies: { yjs: "1" } }) };
    expect(check(files).map((v) => v.specifier)).toEqual(["yjs"]);
  });

  it("flags test helpers in code that ships, ours or another package's", () => {
    const pkg = manifest({ dependencies: { "@workspace/db": "1" } });
    const code = 'import "./testing.ts"; import "../queue-testing.ts"; import "@workspace/db/testing"; import "./testkit.ts"; import "./harness.ts"; import "./fuzz.ts"; import "./bench/bin.ts"; import "./x.test.ts";';
    const found = check({ "packages/a/src/x.ts": code, "packages/a/package.json": pkg });
    expect(found.map((v) => v.specifier)).toEqual(["./testing.ts", "../queue-testing.ts", "@workspace/db/testing", "./testkit.ts", "./harness.ts", "./fuzz.ts", "./bench/bin.ts", "./x.test.ts"]);
    expect(found.every((v) => v.rule === "test-helper" && v.why === TEST_ONLY)).toBe(true);
  });

  it("flags everything when the package has no manifest, and throws on a broken one", () => {
    expect(check({ "apps/a/src/x.ts": 'import "yjs";' })).toHaveLength(1);
    expect(() => check({ "apps/a/src/x.ts": 'import "yjs";', "apps/a/package.json": "{oops" })).toThrow(SyntaxError);
  });

  it("fails the run and says what to do, without the editor's rule", () => {
    const r = report(1, check({ "apps/a/src/x.ts": 'import "yjs";', "apps/a/package.json": manifest({}) }));
    expect(r.code).toBe(1);
    expect(r.err).toEqual(["boundaries: 1 violation(s):", `  apps/a/src/x.ts:1  yjs  (${NOT_INSTALLED})`]);
  });

  it("finds nothing in types, comments, strings, or calls that only look like loading", () => {
    expect(loads('import type { A } from "a"; import type B from "b"; export type { C } from "c"; export type * from "d"; type D = import("e").E;')).toEqual([]);
    expect(loads('// import "a";\n/* import "b"; */\nconst s = \'import "c"\'; path.resolve("d"); load("e"); import(name); require();')).toEqual([]);
  });
});

describe("edge cases", () => {
  it("looks quickly for at least everything the parser finds, across lines and comments", () => {
    const code = 'import a from\n  "a"; import /* x */ "b"; import{c}from"c"; await import(\n  /* @vite-ignore */ "d"\n); require( // y\n "e"); require.resolve("f"); import.meta.resolve(`g`); export*from "h"; import type { I } from "i";';
    expect(loads(code)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
    expect(mightLoad(code)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
    expect(check({ "apps/a/src/x.ts": code, "apps/a/package.json": manifest({}) }).map((v) => v.specifier)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
  });

  it("isn't taken in by a type, comment or string that made it look", () => {
    const code = 'import type { A } from "a"; // import "b"\nconst s = \'import "c"\';';
    expect(mightLoad(code)).toEqual(["a", "b", "c"]);
    expect(check({ "apps/a/src/x.ts": code, "apps/a/package.json": manifest({}) })).toEqual([]);
  });

  it("counts an import of types alone when it isn't marked as one, since the module still loads", () => {
    expect(loads('import { type A } from "a"; import {} from "b"; export { type C } from "c";')).toEqual(["a", "b", "c"]);
  });

  it("reads comments inside an import, several on a line, JSX and Windows line endings", () => {
    expect(loads('import {\n  a, // from "no"\n  /* b */ c,\n} from "yes"; import "too";')).toEqual(["yes", "too"]);
    expect(loads('import a from "a";\nconst b = <p>import "no" from "it"</p>;', "apps/a/src/x.tsx")).toEqual(["a"]);
    expect(runtimeImports("x.ts", 'x;\r\nimport "a";\r\n')).toEqual([{ specifier: "a", line: 2 }]);
    expect(loads("")).toEqual([]);
  });

  it("names the package of a subpath, scoped or not", () => {
    expect(["a", "a/b/c", "@s/a", "@s/a/b/c", "fs", "fs/promises", "node:test", "..", "/abs"].map(packageOf)).toEqual(["a", "a", "@s/a", "@s/a", null, null, null, null, null]);
  });

  it("reads a manifest with no name or dependencies", () => {
    expect([...installedFor("{}")]).toEqual([]);
    expect([...installedFor(manifest({ devDependencies: { a: "1" } }))]).toEqual(["@workspace/a"]);
  });

  it("doesn't take names that only contain a helper's word for test code", () => {
    for (const file of ["src/contesting.ts", "src/testing-notes.ts", "src/workbench/a.ts", "src/latest.ts"]) expect(TEST_CODE.test(file), file).toBe(false);
    const code = 'import "./contesting.ts"; import "./workbench/a.ts"; import "./latest.ts";';
    expect(check({ "apps/a/src/x.ts": code, "apps/a/package.json": manifest({}) })).toEqual([]);
  });

  it("checks only the source of apps and packages, and skips deleted files", () => {
    const code = 'import "yjs";';
    expect(check({ "tools/a/src/x.ts": code, "spikes/a/src/x.ts": code, "apps/a/e2e/x.ts": code, "apps/a/vite.config.ts": code, "apps/a/src/x.css": code })).toEqual([]);
    expect(checkRuntime(["apps/a/src/gone.ts"], () => undefined)).toEqual([]);
  });

  it("stays beside the editor's rules, whose line is still given for theirs", () => {
    const files: Record<string, string> = { "apps/a/src/x.ts": 'import "@tiptap/core";', "apps/a/package.json": manifest({}) };
    const both = [...checkRepo(Object.keys(files), (p) => files[p]), ...check(files)];
    expect(both.map((v) => v.rule)).toEqual(["editor", "dependency"]);
    expect(report(2, both).err.at(-1)).toContain("CLAUDE.md");
  });
});
