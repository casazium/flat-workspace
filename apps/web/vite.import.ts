import type { Plugin } from "vite";

/**
 * Build settings the importer needs in a browser (docs/design/import-check.md, sections 1 and 2), for every Vite build
 * that bundles `@workspace/import/browser`: the parity harness now, the /check page later. Use them in `plugins` and in
 * `worker.plugins`, since the parser runs in a worker bundled on its own.
 */
export function importerPlugins(): Plugin[] {
  return [
    {
      // The browser entry must not reach Node's built-ins: a `node:` import is a build error, not a runtime one.
      name: "importer:no-node-builtins",
      enforce: "pre",
      resolveId(id, importer) {
        if (id.startsWith("node:")) this.error(`${importer ?? "an entry"} imports ${id}, which a browser doesn't have`);
        return null;
      },
    },
    {
      // decode-named-character-reference's browser build decodes entities through the DOM, which a worker doesn't have
      // and which would make results depend on the engine. Its table build is the one Node uses.
      name: "importer:entity-table",
      enforce: "pre",
      async resolveId(id, importer, options) {
        if (id !== "decode-named-character-reference") return null;
        const found = await this.resolve(id, importer, { ...options, skipSelf: true });
        return found === null ? null : { ...found, id: found.id.replace(/index\.dom\.js$/, "index.js") };
      },
    },
  ];
}
