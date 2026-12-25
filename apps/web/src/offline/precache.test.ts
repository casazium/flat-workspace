import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECK_SHELL, LINK_PAGE, linkPage, manifestFor as manifestOf, precache, servedAsDeployed, type Shell } from "./precache.ts";

/** The manifest of a build whose files each hold their own name. */
const manifestFor = (names: readonly string[], shell?: Shell) => manifestOf(Object.fromEntries(names.map((n) => [n, n])), shell);

type File = { fileName: string; type: "chunk" | "asset"; code?: string; imports?: string[]; source?: string | Uint8Array };
type Bundle = Record<string, File>;
const PAGE = '<!doctype html>\n<html>\n  <head>\n    <meta http-equiv="Content-Security-Policy" content="default-src \'self\'; img-src \'self\' data: https: http:" />\n    <title>W</title>\n  </head>\n  <body></body>\n</html>\n';
const chunk = (fileName: string, code = ""): File => ({ fileName, type: "chunk", code, imports: [] });
const bundleOf = (...files: File[]): Bundle => Object.fromEntries([...files, ...(files.some((f) => f.fileName === "index.html") ? [] : [{ fileName: "index.html", type: "asset" as const, source: PAGE }])].map((f) => [f.fileName, f]));
function generate(bundle: Bundle, plugin = precache()) {
  const hook = plugin.generateBundle as unknown as { order: string; handler: (o: unknown, b: Bundle) => void };
  const emitFile = (f: File) => void (bundle[f.fileName] = f);
  hook.handler.call({ emitFile }, {}, bundle);
  return bundle;
}

describe("positive", () => {
  it("leaves out SQLite's encryption builds, which the app never loads, and keeps the others", () => {
    const m = manifestFor(["assets/mc-wa-sqlite-a1.wasm", "assets/mc-wa-sqlite-async-b2.js", "assets/wa-sqlite-async-c3.wasm", "assets/wa-sqlite-d4.js", "assets/worker-e5.js"]);
    expect(m.files).toEqual(["/assets/wa-sqlite-async-c3.wasm", "/assets/wa-sqlite-d4.js", "/assets/worker-e5.js"]);
    expect(manifestFor(["mc-wa-sqlite.wasm", "assets/notmc-wa-sqlite.wasm"]).files).toEqual(["/assets/notmc-wa-sqlite.wasm", "/mc-wa-sqlite.wasm"]);
  });

  it("lists every built file but the worker, maps and the pages, with a version from what they hold", () => {
    const m = manifestFor(["index.html", "link.html", "sw.js", "assets/b.css", "assets/a.js", "assets/a.js.map"]);
    expect(m.files).toEqual(["/assets/a.js", "/assets/b.css"]);
    expect(m.version).toMatch(/^[0-9a-f]{12}$/);
  });

  it("puts the manifest in front of the worker's code, and builds the worker as sw.js", () => {
    const bundle = generate(bundleOf(chunk("sw.js", "work();"), chunk("assets/a.js")));
    expect(bundle["sw.js"]!.code).toMatch(/^self\.__PRECACHE__ = \{"version":"[0-9a-f]{12}","files":\["\/assets\/a\.js",[^\]]+\],"shell":"\/","cache":"fw-shell-","keep":true\};\nwork\(\);$/);
    const config = (precache().config as unknown as () => { build: { rollupOptions: { output: { entryFileNames: (c: { name: string }) => string } } } })();
    expect(config.build.rollupOptions.output.entryFileNames({ name: "sw" })).toBe("sw.js");
    expect(config.build.rollupOptions.output.entryFileNames({ name: "main" })).toBe("assets/[name]-[hash].js");
  });
});

describe("positive, the import check's shell", () => {
  it("serves its files under /check/, keeps its own cache prefix, and builds from its own page", () => {
    const m = manifestFor(["index.html", "sw.js", "assets/a.js"], CHECK_SHELL);
    expect(m).toMatchObject({ files: ["/check/assets/a.js"], shell: "/check/", cache: "fw-check-" });
    expect(m.version).not.toBe(manifestFor(["index.html", "sw.js", "assets/a.js"]).version);
    const bundle = generate(bundleOf(chunk("sw.js"), chunk("assets/a.js")), precache(CHECK_SHELL));
    expect(bundle["sw.js"]!.code).toContain('"files":["/check/assets/a.js"],"shell":"/check/","cache":"fw-check-"};');
    // It can't be installed, so its page is left as it was, and it has no link page.
    expect(bundle["index.html"]!.source).toBe(PAGE);
    expect(Object.keys(bundle).sort()).toEqual(["assets/a.js", "index.html", "sw.js"]);
    const config = (precache(CHECK_SHELL, "check.html").config as unknown as () => { build: { rollupOptions: { input: Record<string, string> } } })();
    expect(config.build.rollupOptions.input.main).toBe("check.html");
    expect(config.build.rollupOptions.input.sw).toMatch(/\/src\/offline\/sw\.ts$/);
  });
});

describe("positive, the installed app", () => {
  it("puts the tags and the worker's own version in the page, keeps them out of the link page, and precaches the icons", () => {
    const bundle = generate(bundleOf(chunk("sw.js"), chunk("assets/a.js")));
    const manifest = JSON.parse(/__PRECACHE__ = (.*);/.exec(bundle["sw.js"]!.code!)![1]!) as { version: string; files: string[] };
    const page = String(bundle["index.html"]!.source);
    expect(page).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(page).toContain(`<meta name="app-version" content="${manifest.version}" />\n  </head>`);
    expect(bundle[LINK_PAGE]!.source).toBe(PAGE.replace("data:", "data: blob:"));
    expect(page).not.toContain("blob:");
    expect(manifest.files).toEqual(["/assets/a.js", "/icons/apple-180.png", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/maskable-512.png", "/manifest.webmanifest"]);
    for (const f of manifest.files.slice(1)) expect(bundle[f.slice(1)]!.source!.length, f).toBeGreaterThan(100);
  });

  it("reads a page Vite left as bytes", () => {
    const bundle = generate(bundleOf(chunk("sw.js"), { fileName: "index.html", type: "asset", source: new TextEncoder().encode(PAGE) }));
    expect(String(bundle["index.html"]!.source)).toContain("app-version");
  });

  it("is served from vite preview as Caddy serves it: a link's own page, and 404 for a built file that's gone", () => {
    const root = mkdtempSync(join(tmpdir(), "fw-preview-"));
    try {
      mkdirSync(join(root, "dist/assets"), { recursive: true });
      writeFileSync(join(root, "dist/assets/a.js"), "");
      type Request = { url?: string };
      let serve!: (request: Request, response: { statusCode: number; end: () => void }, next: () => void) => void;
      (servedAsDeployed().configurePreviewServer as unknown as (server: unknown) => void)({ config: { root, build: { outDir: "dist" } }, middlewares: { use: (fn: typeof serve) => (serve = fn) } });
      const ask = (url?: string) => {
        const [request, response] = [{ ...(url === undefined ? {} : { url }) } as Request, { statusCode: 200, end: () => {} }];
        let passed = false;
        serve(request, response, () => (passed = true));
        return passed ? (request.url ?? "/") : response.statusCode;
      };
      expect([ask("/s/token?x=1"), ask("/assets/a.js?v"), ask("/assets/gone.js"), ask("/p/p_1"), ask("/assets/../x"), ask("/"), ask()]).toEqual(["/link.html", "/assets/a.js?v", 404, "/p/p_1", "/assets/../x", "/", "/"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("negative", () => {
  it("fails the build when the worker would need another file, or the page is missing or has no head", () => {
    expect(() => generate(bundleOf({ ...chunk("sw.js"), imports: ["assets/shared.js"] }))).toThrow("the service worker imports assets/shared.js");
    expect(() => generate({ "sw.js": chunk("sw.js") })).toThrow("the page is missing");
    expect(() => generate(bundleOf(chunk("sw.js"), { fileName: "index.html", type: "asset", source: "<p>" }))).toThrow("no </head>");
  });

  it("fails the build when the worker is missing or isn't a chunk", () => {
    expect(() => generate(bundleOf(chunk("assets/a.js")))).toThrow("service worker chunk is missing");
    expect(() => generate(bundleOf({ fileName: "sw.js", type: "asset", source: "" }))).toThrow("service worker chunk is missing");
  });
});

describe("edge cases", () => {
  it("changes the version with what any file holds, its name unchanged: the page, an icon and the worker included", () => {
    const files = { "index.html": "page", "sw.js": "worker", "icons/icon.png": new Uint8Array([1, 2]) };
    const version = manifestOf(files).version;
    expect(manifestOf({ ...files }).version).toBe(version);
    for (const change of [{ "index.html": "page!" }, { "sw.js": "worker!" }, { "icons/icon.png": new Uint8Array([1, 3]) }]) expect(manifestOf({ ...files, ...change }).version).not.toBe(version);
    // The link page is served to people without the app, so it isn't kept and isn't a new version.
    expect(manifestOf({ ...files, "link.html": "x" }).version).toBe(version);
    // Text moved from one file to the next is a change too.
    expect(manifestOf({ a: "x", b: "" }).version).not.toBe(manifestOf({ a: "", b: "x" }).version);
  });

  it("changes the version when any file changes, and keeps it when only the order does", () => {
    expect(manifestFor(["assets/a-1.js"]).version).not.toBe(manifestFor(["assets/a-2.js"]).version);
    expect(manifestFor(["a", "b"]).version).toBe(manifestFor(["b", "a"]).version);
    expect(manifestFor([]).files).toEqual([]);
  });
});

describe("negative, the link page's policy", () => {
  it("refuses to build a link page that would block its images, rather than ship one", () => {
    for (const html of ["", "<html></html>", PAGE.replace("img-src", "font-src"), PAGE.replace("http-equiv", "name")]) expect(() => linkPage(html), html).toThrow("policy for images");
  });
});
