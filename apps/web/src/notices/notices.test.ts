import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Rollup } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { noticeOf, noticesFor, packageFolder, packedIn, render, toolOf } from "./notices.ts";
import { PACKED, packedText, WITHOUT_FILE } from "./packed.ts";
import { filesIn, notices, NOTICES_FILE } from "./plugin.ts";

/** The licenses of other people's work, in every build (decision 0156). */

const WEB = fileURLToPath(new URL("../../", import.meta.url));
let root: string;
beforeAll(() => void (root = mkdtempSync(join(tmpdir(), "notices-"))));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const write = (path: string, text: string) => (mkdirSync(dirname(join(root, path)), { recursive: true }), writeFileSync(join(root, path), text));
/** A package in the temporary folder's node_modules, with these files besides its package.json and index.js. */
function pack(name: string, files: Record<string, string> = { LICENSE: `MIT License\n\nCopyright ${name}` }, about: object = { license: "MIT" }): string {
  write(`node_modules/${name}/package.json`, JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js", ...about }));
  write(`node_modules/${name}/index.js`, `export const hello = () => console.log(${JSON.stringify(name)});\nexport const unused = 1;`);
  for (const [file, text] of Object.entries(files)) write(`node_modules/${name}/${file}`, text);
  return join(root, "node_modules", name);
}
/** What a real build with the plugin writes to licenses.txt. */
async function built(script: string, also: Parameters<typeof notices>[0] = []): Promise<string> {
  write("main.js", script);
  const { plugin, inWorkers } = notices(also);
  const out = (await build({ root, configFile: false, logLevel: "silent", plugins: [plugin], worker: { format: "es", plugins: () => [inWorkers()] }, build: { write: false, rollupOptions: { input: join(root, "main.js") } } })) as Rollup.RollupOutput;
  const file = out.output.find((f) => f.fileName === NOTICES_FILE);
  return file?.type === "asset" ? String(file.source) : "";
}

describe("positive", () => {
  it("lists what a build holds, a worker's libraries among it, and not what was left out", async () => {
    for (const name of ["alpha", "@scope/beta", "in-worker", "dropped", "never"]) pack(name);
    write("worker.js", `import { hello } from "in-worker";\nhello();`);
    const text = await built(`import { hello } from "alpha";\nimport { hello as b } from "@scope/beta";\nimport { unused } from "dropped";\nhello(); b(); new Worker(new URL("./worker.js", import.meta.url), { type: "module" });`);
    for (const name of ["alpha", "@scope/beta", "in-worker"]) expect(text).toContain(`${name} 1.0.0 (MIT)\n\nMIT License\n\nCopyright ${name}`);
    expect(text).not.toMatch(/dropped|never/);
    expect(text).toMatch(/^Decklepad includes work by other people/);
  });

  it("adds what the build can't see: a font, and what is packed inside a package", async () => {
    pack("alpha");
    expect(await built(`import { hello } from "alpha"; hello();`, [{ name: "A font", license: "OFL-1.1", text: "Font license" }])).toContain("A font (OFL-1.1)\n\nFont license");
    const host = { name: "host", version: "2.0.0", license: "MIT", text: "host's" };
    const table = [{ host: "host", version: "2.0.0", parts: [{ name: "inner", version: "3.1.0", license: "ISC", file: "inner.txt" }] }];
    expect(packedIn([host], table, (file) => `text of ${file}\r\n`)).toEqual([{ name: "inner", version: "3.1.0", license: "ISC", text: "text of inner.txt", within: "host" }]);
    expect(render(packedIn([host], table, () => "x"))).toContain("inner 3.1.0 (ISC), in host");
  });

  it("gives the Unicode tables' license with the tables", () => {
    const [unicode] = noticesFor(["/repo/packages/formula/src/eval/unicode-v1.json"], WEB);
    expect(unicode).toMatchObject({ name: "Unicode Character Database", license: "Unicode-3.0" });
    expect(unicode!.text).toMatch(/UNICODE LICENSE V3/i);
  });

  it("says each license once, under everything it covers, in the order of the names", () => {
    const text = render([
      { name: "zeta", version: "1.0.0", license: "MIT", text: "Same" },
      { name: "Beta", license: "ISC", text: "Other" },
      { name: "alpha", version: "2.0.0", license: "MIT", text: "Same" },
    ]);
    expect(text.match(/Same/g)).toHaveLength(1);
    expect(text).toMatch(/alpha 2\.0\.0 \(MIT\)\nzeta 1\.0\.0 \(MIT\)\n\nSame\n\n-+\nBeta \(ISC\)\n\nOther\n/);
  });

  it("has the text and the owner of everything known to be packed inside what we ship", () => {
    const parts = [...PACKED.flatMap((p) => p.parts), ...Object.entries(WITHOUT_FILE).map(([name, known]) => ({ name, ...known }))];
    /** Whose each text is. Several Rust libraries by one author name nobody in theirs. */
    const owners: Record<string, string> = {
      "base64-js.txt": "Jameson Little", "buffer.txt": "Feross Aboukhadijeh", "ieee754.txt": "Fair Oaks Labs", "rsocket.txt": "Apache License",
      "sqlite.txt": "public domain", "sqlite3-multiple-ciphers.txt": "Ulrich Telle", "sha2.txt": "Olivier Gay", "libaegis.txt": "Frank Denis",
      "powersync-sqlite-core.txt": "Copyright 2023 Journey Mobile, Inc.", "sqlite-wasm.txt": "Ryusei Yamaguchi", "emscripten.txt": "Emscripten authors", "musl.txt": "Rich Felker",
      "rust.txt": "The Rust Project Contributors", "bytes.txt": "Carl Lerche", "const-format.txt": "Matias Rodriguez", "konst.txt": "Matias Rodriguez", "memchr.txt": "Andrew Gallant",
      "num-traits.txt": "The Rust Project Developers", "serde-with.txt": "Copyright (c) 2015", "uuid.txt": "Ashley Mannix", "format.txt": "Sami Samhuri", "mit-no-names.txt": "Permission is hereby granted",
    };
    expect(new Set(parts.map((p) => p.file))).toEqual(new Set(Object.keys(owners)));
    expect(readdirSync(join(WEB, "src/notices/packed")).sort()).toEqual(Object.keys(owners).sort());
    const terms: Record<string, RegExp> = { MIT: /Permission is hereby granted/i, "BSD-3-Clause": /Redistributions in binary form must reproduce/, "Apache-2.0": /TERMS AND CONDITIONS FOR USE, REPRODUCTION/, Zlib: /provided 'as-is'/, "Public domain": /public domain/ };
    for (const { file, name, license } of parts) {
      expect(packedText(file), name).toContain(owners[file]);
      expect(packedText(file), name).toMatch(terms[license]!);
    }
  });
});

describe("positive: the packages installed", () => {
  it("names what's packed inside them, checked for the versions we have", () => {
    const internals = realpathSync(join(WEB, "node_modules/@powersync/shared-internals"));
    const sqlite = realpathSync(join(realpathSync(join(WEB, "node_modules/@powersync/web")), "../../@journeyapps/wa-sqlite"));
    const names = noticesFor([`${internals}/dist/websockets.mjs`, `${sqlite}/dist/wa-sqlite.wasm`], WEB).map((n) => n.name);
    expect(names).toEqual(expect.arrayContaining(["@powersync/shared-internals", "rsocket-core", "ieee754", "@journeyapps/wa-sqlite", "SQLite", "PowerSync SQLite core", "serde (Rust)"]));
  });
});

describe("negative", () => {
  it("stops the build for packages with no license, naming every one", async () => {
    pack("bare", {});
    pack("also-bare", { LICENSE: "  \n" });
    await expect(built(`import { hello } from "bare";\nimport { hello as b } from "also-bare";\nhello(); b();`)).rejects.toThrow(/bare 1\.0\.0 has no license file; also-bare 1\.0\.0 has no license file/);
  });

  it("stops the build when a package with others packed inside has another version", () => {
    const [{ host, version }] = PACKED as [(typeof PACKED)[number]];
    expect(() => packedIn([{ name: host, version: `${version}9`, license: "MIT", text: "" }])).toThrow(`${host} is ${version}9, and what's packed inside it was checked for ${version}`);
  });

  it("stops the build for code whose owner it can't tell", () => {
    expect(() => noticesFor(["\0mystery/helper.js"], WEB)).toThrow(/mystery\/helper\.js" is in the build, and whose it is isn't known/);
    // Vite is there, and the bundler it brings isn't.
    pack("vite");
    expect(() => noticesFor(["\0rolldown/runtime.js"], root)).toThrow("notices: rolldown is in the build but isn't installed");
  });

  it("knows a package without its text only by the version that was looked at", () => {
    const folder = pack("format", {}, { version: "0.2.2" });
    expect(noticeOf(folder)).toMatchObject({ license: "MIT", text: expect.stringContaining("Sami Samhuri") });
    pack("format", {}, { version: "0.2.3" });
    expect(() => noticeOf(folder)).toThrow("format 0.2.3 has no license file");
  });
});

describe("edge cases", () => {
  it("finds the package a file belongs to, in a store, in another package, on Windows, and not for our own", () => {
    expect(packageFolder("/r/node_modules/.pnpm/zod@4/node_modules/zod/v4/core.js?v=1")).toBe("/r/node_modules/.pnpm/zod@4/node_modules/zod");
    expect(packageFolder("/r/node_modules/a/node_modules/@s/b/index.js")).toBe("/r/node_modules/a/node_modules/@s/b");
    expect(packageFolder("C:\\r\\node_modules\\a\\index.js")).toBe("C:/r/node_modules/a");
    expect(packageFolder("\0/r/node_modules/a/index.js?commonjs-module")).toBe("/r/node_modules/a");
    for (const id of ["/r/apps/web/src/main.tsx", "/r/node_modules/a", ""]) expect(packageFolder(id)).toBeNull();
  });

  it("counts a style that leaves no code and a file copied as it is, and not code that was dropped", () => {
    const chunk = { type: "chunk" as const, modules: { "/a.js": { renderedLength: 5 }, "/gone.js": { renderedLength: 0 }, "/b.css": { renderedLength: 0 }, "/c.css?inline": { renderedLength: 0 } } };
    expect(filesIn({ c: chunk, w: { type: "asset", originalFileNames: ["/x.wasm", "../y.wasm"] }, h: { type: "asset" } }, "/r/site")).toEqual(["/a.js", "/b.css", "/c.css?inline", "/x.wasm", "/r/y.wasm"]);
  });

  it("reads every license and notice a package has, whatever they're called, and only those", () => {
    const folder = pack("many", { "LICENCE.md": "\uFEFFOne  \r\nline", "NOTICE.txt": "Two", COPYING: "Three", "license-checker.js": "code", "LICENSES.json": "{}" });
    expect(noticeOf(folder).text).toBe("Three\n\nOne\nline\n\nTwo");
  });

  it("takes only a tool's own license, and writes 'license below' when a package names none", () => {
    const folder = pack("tool", { "LICENSE.md": "Tool's own\n\n# Licenses of bundled dependencies\nOthers" }, { license: undefined });
    expect(noticeOf(folder)).toMatchObject({ text: "Tool's own", license: "license below" });
    expect(toolOf("\0vite/preload-helper.js")).toBe("vite");
    expect(toolOf("/src/vite/x.js")).toBeNull();
    expect(noticesFor(["\0vite/preload-helper.js", "\0rolldown/runtime.js"], WEB).map((n) => n.name)).toEqual(["vite", "rolldown"]);
  });

  it("writes a list for a build with nobody else's work in it, and names a package used twice once", async () => {
    expect(render([])).toMatch(/^Decklepad includes[^\n]*\n\n$/);
    const folder = pack("alpha");
    expect(noticesFor([`${folder}/index.js`, `${folder}/other.js`], WEB)).toHaveLength(1);
    expect(noticesFor([], WEB)).toEqual([]);
  });
});
