import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { checkPolicy } from "../src/check/csp.ts";
import { notices } from "../src/notices/plugin.ts";
import { CHECK_SHELL, precache } from "../src/offline/precache.ts";
import { importerPlugins } from "../vite.import.ts";

/**
 * The import check (docs/design/import-check.md, section 5), built on its own so the page loads none of the workspace
 * app: served at /check/, with its own service worker and security policy. `pnpm build` builds it into dist/check
 * after the app.
 */
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const { plugin: licenses, inWorkers } = notices();
export default defineConfig({
  root: here("."),
  base: CHECK_SHELL.base,
  // VITE_CONTACT_EMAIL, the "send us the report" address, comes from apps/web's environment, as the app's settings do.
  envDir: here(".."),
  plugins: [react(), ...importerPlugins(), precache(CHECK_SHELL), licenses, ...checkPolicy()],
  worker: { format: "es", plugins: () => [...importerPlugins(), inWorkers()] },
  // Vite's modulepreload polyfill fetches scripts with fetch(), which connect-src 'none' blocks.
  build: { outDir: here("../dist/check"), emptyOutDir: true, modulePreload: { polyfill: false } },
  server: { port: 4332, strictPort: true },
  preview: { port: 4333, strictPort: true },
});
