import { readdirSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The server runs on Node as its files are, without a build. The tests and the type check read TypeScript with tools of
 * their own, which take some of it that Node doesn't: the server then wouldn't start (decision 0208).
 */
const SRC = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
const reads = (code: string) => stripTypeScriptTypes(code, { mode: "strip" });

describe("positive", () => {
  it("Node reads every file of the server", () => {
    expect(files).toContain("app.ts");
    const refused = files.flatMap((file) => {
      try {
        reads(readFileSync(join(SRC, file), "utf8"));
        return [];
      } catch (error) {
        return [`${file}: ${(error as Error).message}`];
      }
    });
    expect(refused).toEqual([]);
  });
});

describe("negative", () => {
  it("doesn't read what has to be built first", () => {
    for (const code of ["enum A { B }", "class A { constructor(private b: number) {} }", "namespace A { export const b = 1 }"]) expect(() => reads(code), code).toThrow();
  });
});

describe("edge cases", () => {
  it("doesn't read a variable named `of` in a loop, which the other tools do", () => {
    expect(() => reads("for (const of of [1]) console.log(of);")).toThrow();
    expect(() => reads("for (const its of [1]) console.log(its);")).not.toThrow();
  });
});
