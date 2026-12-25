import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { noticesFor, render, type Notice } from "./notices.ts";

/** Where each build serves its list, beside its page. */
export const NOTICES_FILE = "licenses.txt";
const WEB = fileURLToPath(new URL("../../", import.meta.url));

type Built = Readonly<Record<string, { type: "chunk"; modules: Readonly<Record<string, { renderedLength: number }>> } | { type: "asset"; originalFileNames?: readonly string[] }>>;

/** The files that ended up in a build: code that wasn't dropped, styles, and files copied as they are (.wasm). */
export function filesIn(bundle: Built): string[] {
  return Object.values(bundle).flatMap((file) =>
    file.type === "asset" ? [...(file.originalFileNames ?? [])] : Object.entries(file.modules).flatMap(([id, m]) => (m.renderedLength > 0 || /\.css($|\?)/.test(id) ? [id] : [])),
  );
}

/**
 * Writes licenses.txt into a build. Web workers are built on their own, before the page's build ends, so `inWorkers`
 * goes in `worker.plugins` and tells `plugin` what they hold. List `plugin` after `precache`: the file isn't kept for use
 * offline, which would add it to every visitor's download. `also`: work the bundler doesn't see, such as a font.
 */
export function notices(also: readonly Notice[] = []): { plugin: Plugin; inWorkers: () => Plugin } {
  const seen = new Set<string>();
  return {
    inWorkers: () => ({
      name: "notices:workers",
      generateBundle: { order: "post", handler: (_options, bundle) => filesIn(bundle).forEach((id) => seen.add(id)) },
    }),
    plugin: {
      name: "notices",
      apply: "build",
      generateBundle: {
        order: "post",
        handler(_options, bundle) {
          const all = [...also, ...noticesFor([...seen, ...filesIn(bundle)], WEB)];
          this.emitFile({ type: "asset", fileName: NOTICES_FILE, source: render(all) });
        },
      },
    },
  };
}
