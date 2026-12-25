import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { defineConfig, loadEnv } from "vite";
import { checkPolicy } from "../src/check/csp.ts";
import { notices } from "../src/notices/plugin.ts";
import { PAGES } from "../src/site/pages.tsx";
import { prerender } from "../src/site/prerender.tsx";

/**
 * The public site (docs/design/production-and-site.md, part C; decision 0141): static files for decklepad.com, built
 * on its own into dist-site so it loads none of the app and the app's build holds none of it. It sends the import
 * check's policy: scripts, styles, images and fonts from our own origin, and no request a script could make.
 */
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
/** Copied from public/ as it is, so the build doesn't see it. */
const FIGTREE = { name: "Figtree (font)", license: "OFL-1.1", text: readFileSync(here("public/fonts/figtree/OFL.txt"), "utf8") };
export default defineConfig(({ mode }) => ({
  root: here("."),
  // Each page is a file of its own: an address without one is not found, rather than the home page.
  appType: "mpa",
  envDir: here(".."),
  // VITE_APP_URL is the app that "Sign in" and the footer open: production's, unless a build says otherwise.
  plugins: [react(), prerender(loadEnv(mode, here(".."), "VITE_")["VITE_APP_URL"]), notices([FIGTREE]).plugin, ...checkPolicy()],
  // Vite's modulepreload polyfill fetches scripts with fetch(), which connect-src 'none' blocks; a file inlined as a
  // data: URL would be blocked too.
  build: { outDir: here("../dist-site"), emptyOutDir: true, assetsInlineLimit: 0, modulePreload: { polyfill: false }, rollupOptions: { input: PAGES.map((page) => here(page.file)) } },
  server: { port: 4334, strictPort: true },
  preview: { port: 4335, strictPort: true },
}));
