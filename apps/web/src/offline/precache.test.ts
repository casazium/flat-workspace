import { describe, expect, it } from "vitest";
import { manifestFor, precache } from "./precache.ts";

type Bundle = Record<string, { fileName: string; type: "chunk" | "asset"; code?: string }>;
function generate(bundle: Bundle) {
  const plugin = precache();
  (plugin.generateBundle as unknown as (o: unknown, b: Bundle) => void).call({}, {}, bundle);
  return bundle;
}

describe("positive", () => {
  it("leaves out SQLite's encryption builds, which the app never loads, and keeps the others", () => {
    const m = manifestFor(["assets/mc-wa-sqlite-a1.wasm", "assets/mc-wa-sqlite-async-b2.js", "assets/wa-sqlite-async-c3.wasm", "assets/wa-sqlite-d4.js", "assets/worker-e5.js"]);
    expect(m.files).toEqual(["/assets/wa-sqlite-async-c3.wasm", "/assets/wa-sqlite-d4.js", "/assets/worker-e5.js"]);
    expect(manifestFor(["mc-wa-sqlite.wasm", "assets/notmc-wa-sqlite.wasm"]).files).toEqual(["/assets/notmc-wa-sqlite.wasm", "/mc-wa-sqlite.wasm"]);
  });

  it("lists every built file but the worker, maps and the page, with a version from their names", () => {
    const m = manifestFor(["index.html", "sw.js", "assets/b.css", "assets/a.js", "assets/a.js.map"]);
    expect(m.files).toEqual(["/assets/a.js", "/assets/b.css"]);
    expect(m.version).toMatch(/^[0-9a-f]{12}$/);
  });

  it("puts the manifest in front of the worker's code, and builds the worker as sw.js", () => {
    const bundle = generate({ "sw.js": { fileName: "sw.js", type: "chunk", code: "work();" }, "assets/a.js": { fileName: "assets/a.js", type: "chunk", code: "" } });
    expect(bundle["sw.js"]!.code).toMatch(/^self\.__PRECACHE__ = \{"version":"[0-9a-f]{12}","files":\["\/assets\/a\.js"\]\};\nwork\(\);$/);
    const config = (precache().config as unknown as () => { build: { rollupOptions: { output: { entryFileNames: (c: { name: string }) => string } } } })();
    expect(config.build.rollupOptions.output.entryFileNames({ name: "sw" })).toBe("sw.js");
    expect(config.build.rollupOptions.output.entryFileNames({ name: "main" })).toBe("assets/[name]-[hash].js");
  });
});

describe("negative", () => {
  it("fails the build when the worker is missing or isn't a chunk", () => {
    expect(() => generate({ "assets/a.js": { fileName: "assets/a.js", type: "chunk", code: "" } })).toThrow("service worker chunk is missing");
    expect(() => generate({ "sw.js": { fileName: "sw.js", type: "asset" } })).toThrow("service worker chunk is missing");
  });
});

describe("edge cases", () => {
  it("changes the version when any file changes, and keeps it when only the order does", () => {
    expect(manifestFor(["assets/a-1.js"]).version).not.toBe(manifestFor(["assets/a-2.js"]).version);
    expect(manifestFor(["a", "b"]).version).toBe(manifestFor(["b", "a"]).version);
    expect(manifestFor([]).files).toEqual([]);
  });
});
