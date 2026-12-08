import { createHash } from "node:crypto";
import type { Plugin } from "vite";

/**
 * Builds the service worker at /sw.js and gives it the list of files to precache (M1 plan, step 8; decision 0016).
 * The list is every other file in the build, so the worker's cache name changes whenever any of them does. SQLite's
 * builds with encryption (`mc-` files, about 3.8 MB) are left out: PowerSync loads them only with an encryption key,
 * which the app never sets (M2 PR 10a).
 */
const UNUSED = /^assets\/mc-wa-sqlite/;

export function manifestFor(fileNames: readonly string[]): { version: string; files: string[] } {
  const files = fileNames
    .filter((f) => f !== "sw.js" && !f.endsWith(".map") && f !== "index.html" && !UNUSED.test(f))
    .map((f) => `/${f}`)
    .sort();
  const version = createHash("sha256").update(files.join("\n")).digest("hex").slice(0, 12);
  return { version, files };
}

export function precache(): Plugin {
  return {
    name: "flat-workspace-precache",
    apply: "build",
    config: () => ({
      build: {
        rollupOptions: {
          input: { main: "index.html", sw: "src/offline/sw.ts" },
          output: { entryFileNames: (chunk: { name: string }) => (chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js") },
        },
      },
    }),
    generateBundle(_options, bundle) {
      const worker = Object.values(bundle).find((file) => file.fileName === "sw.js");
      if (worker === undefined || worker.type !== "chunk") throw new Error("precache: the service worker chunk is missing");
      // Only file names and a hash go in, as a JSON literal; the worker reads it from self.__PRECACHE__.
      worker.code = `self.__PRECACHE__ = ${JSON.stringify(manifestFor(Object.keys(bundle)))};\n${worker.code}`;
    },
  };
}
