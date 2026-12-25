import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { notices } from "./src/notices/plugin.ts";
import { precache, servedAsDeployed } from "./src/offline/precache.ts";

// The web app. No analytics and no third-party requests. In development, /api goes to apps/server (:4323) and /sync to
// apps/sync (:4322), so the session cookie and the page-body socket stay same-origin under the page's CSP. /powersync/
// goes to the product's PowerSync (:8090, spikes/row-sync/docker-compose.yml) without its prefix, as Caddy does; the
// end-to-end stack sets POWERSYNC_PORT to its own PowerSync's (:8091).
const powersync = `http://127.0.0.1:${process.env["POWERSYNC_PORT"] ?? "8090"}`;
const proxy = {
  "/api": "http://127.0.0.1:4323",
  // The MCP server (M6 PR 3b): AI tools connect to the app's own origin, as they would on staging.
  "/mcp": "http://127.0.0.1:4323",
  // How an MCP client finds the OAuth server (M6 PR 4a); /oauth/authorize itself is the app's page.
  "/.well-known/oauth-protected-resource": "http://127.0.0.1:4323",
  "/.well-known/oauth-authorization-server": "http://127.0.0.1:4323",
  // Where to report a security problem (decision 0101), from the server's SECURITY_CONTACT.
  "/.well-known/security.txt": "http://127.0.0.1:4323",
  "/sync": { target: "ws://127.0.0.1:4322", ws: true },
  "^/powersync/": { target: powersync, ws: true, rewrite: (path: string) => path.replace(/^\/powersync/, "") },
};
const { plugin: licenses, inWorkers } = notices();
export default defineConfig({
  plugins: [react(), precache(), licenses, servedAsDeployed()],
  // PowerSync's SQLite loads its WebAssembly and workers by URL; pre-bundling them breaks those URLs (M2 PR 10a).
  optimizeDeps: { exclude: ["@journeyapps/wa-sqlite", "@powersync/web"] },
  worker: { format: "es", plugins: () => [inWorkers()] },
  server: { port: 4320, strictPort: true, proxy },
  preview: { port: 4321, strictPort: true, proxy },
});
