import { defineConfig } from "vite";

// The browser bench (M2 PR 1). A production build served by `vite preview`, so timings include minification. The
// preview server proxies PowerSync (/powersync) and spike B's write server (/write) onto the page's own origin, as
// the app's `connect-src 'self'` requires. Start them first: `docker compose up -d --wait` and the runner.
const proxy = {
  "/powersync": { target: "http://127.0.0.1:8089", ws: true, rewrite: (path: string) => path.replace(/^\/powersync/, "") },
  "/write": { target: "http://127.0.0.1:4333", rewrite: (path: string) => path.replace(/^\/write/, "") },
};

// The app's policy (apps/web/index.html), sent as a header, as Caddy would in production. A <meta> policy doesn't
// reach workers, where SQLite's WebAssembly runs; a header on each worker script does. CSP_EXTRA adds sources to
// script-src, to test what the policy would need: e.g. CSP_EXTRA="'wasm-unsafe-eval'".
const extra = process.env["CSP_EXTRA"] ?? "";
const csp = `default-src 'self'; script-src 'self'${extra ? ` ${extra}` : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self'`;

export default defineConfig({
  // wa-sqlite loads its WebAssembly and workers by URL; pre-bundling them breaks those URLs.
  optimizeDeps: { exclude: ["@journeyapps/wa-sqlite", "@powersync/web"] },
  worker: { format: "es" },
  build: { target: "es2022", sourcemap: false },
  preview: { port: 4331, strictPort: true, proxy, headers: { "Content-Security-Policy": csp } },
});
