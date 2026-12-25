import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { installable, installFiles } from "../install/manifest.ts";

/**
 * Builds the service worker at /sw.js and gives it the list of files to precache (M1 plan, step 8; decision 0016).
 * The list is every other file in the build. The version, which names the worker's cache, is a hash of what the files
 * hold, the page and the worker included, so a changed icon or page is a new version too (M1b PR 1). SQLite's
 * builds with encryption (`mc-` files, about 3.8 MB) are left out: PowerSync loads them only with an encryption key,
 * which the app never sets (M2 PR 10a).
 */
const UNUSED = /^assets\/mc-wa-sqlite/;

/**
 * Where a build is served (`base`, ending in "/"), and its service worker's cache prefix; the app's by default. `app`:
 * the workspace app, which can be installed (M1b PR 1) and keeps the files of versions still open in other tabs.
 */
export type Shell = { base: string; cache: string; app?: boolean };
export const APP_SHELL: Shell = { base: "/", cache: "fw-shell-", app: true };
export const CHECK_SHELL: Shell = { base: "/check/", cache: "fw-check-" };
/** The page read-only links are served: the app's, without what makes it installable. */
export const LINK_PAGE = "link.html";

/**
 * The app's page as read-only links are served it. Their images are fetched with the link's token and shown from blob:
 * URLs, so its own policy must allow those as Caddy's for /s/ does: a browser enforces both, and the stricter wins.
 */
export function linkPage(html: string): string {
  const page = html.replace(/(<meta http-equiv="Content-Security-Policy" content="[^"]*img-src 'self' data:)/, "$1 blob:");
  if (page === html) throw new Error("precache: the page's policy for images isn't where the link page's is made from");
  return page;
}

type Content = string | Uint8Array;
export function manifestFor(contents: Readonly<Record<string, Content>>, shell: Shell = APP_SHELL): { version: string; files: string[]; shell: string; cache: string; keep?: boolean } {
  const built = Object.keys(contents)
    .filter((f) => !f.endsWith(".map") && f !== LINK_PAGE)
    .sort();
  const files = built.filter((f) => f !== "sw.js" && f !== "index.html" && !UNUSED.test(f)).map((f) => `${shell.base}${f}`);
  const hash = createHash("sha256").update(shell.base);
  for (const f of built) hash.update(`\n${f}\n`).update(createHash("sha256").update(contents[f]!).digest());
  return { version: hash.digest("hex").slice(0, 12), files, shell: shell.base, cache: shell.cache, ...(shell.app === true ? { keep: true } : {}) };
}

const SW_SOURCE = fileURLToPath(new URL("./sw.ts", import.meta.url));

/** `entry` is the build's HTML page, relative to its root; the service worker is built beside it as sw.js. */
export function precache(shell: Shell = APP_SHELL, entry = "index.html"): Plugin {
  return {
    name: "flat-workspace-precache",
    apply: "build",
    config: () => ({
      build: {
        rollupOptions: {
          input: { main: entry, sw: SW_SOURCE },
          output: { entryFileNames: (chunk: { name: string }) => (chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js") },
        },
      },
    }),
    generateBundle: {
      // After Vite has written the page into the bundle.
      order: "post",
      handler(_options, bundle) {
        const worker = Object.values(bundle).find((file) => file.fileName === "sw.js");
        if (worker === undefined || worker.type !== "chunk") throw new Error("precache: the service worker chunk is missing");
        // A browser runs the worker as a plain script, where an import is an error that would leave the old one in place.
        if (worker.imports.length > 0) throw new Error(`precache: the service worker imports ${worker.imports.join(", ")}`);
        const contents: Record<string, Content> = Object.fromEntries(Object.values(bundle).map((file) => [file.fileName, file.type === "chunk" ? file.code : file.source]));
        if (shell.app === true) {
          const extra = installFiles();
          for (const [fileName, source] of Object.entries(extra)) this.emitFile({ type: "asset", fileName, source });
          Object.assign(contents, extra);
          const page = bundle["index.html"];
          if (page === undefined || page.type !== "asset") throw new Error("precache: the page is missing");
          const html = typeof page.source === "string" ? page.source : new TextDecoder().decode(page.source);
          // The version can't hold itself, so the page is hashed with its tags and no version.
          contents["index.html"] = installable(html, "");
          this.emitFile({ type: "asset", fileName: LINK_PAGE, source: linkPage(html) });
          page.source = installable(html, manifestFor(contents, shell).version);
        }
        // Only file names and a hash go in, as a JSON literal; the worker reads it from self.__PRECACHE__.
        worker.code = `self.__PRECACHE__ = ${JSON.stringify(manifestFor(contents, shell))};\n${worker.code}`;
      },
    },
  };
}

/**
 * Serves the built app from `vite preview` as Caddy does (deploy/staging/Caddyfile): a read-only link gets the link
 * page, and a built file that isn't there is a 404, not the app's page.
 */
export function servedAsDeployed(): Plugin {
  return {
    name: "flat-workspace-preview",
    configurePreviewServer(server) {
      const dist = resolve(server.config.root, server.config.build.outDir);
      server.middlewares.use((request, response, next) => {
        const path = (request.url ?? "/").split("?")[0]!;
        if (path.startsWith("/s/")) request.url = `/${LINK_PAGE}`;
        if (/^\/assets\/[\w.-]+$/.test(path) && !existsSync(join(dist, path))) {
          response.statusCode = 404;
          return void response.end();
        }
        next();
      });
    },
  };
}
