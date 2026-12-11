import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { importerPlugins } from "../vite.import.ts";

/** The parity harness, built as production code is and served by `vite preview` (playwright.parity.config.ts). */
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: importerPlugins(),
  worker: { format: "es", plugins: importerPlugins },
  build: { outDir: fileURLToPath(new URL("../dist-parity", import.meta.url)), emptyOutDir: true },
  preview: { port: 4331, strictPort: true },
});
