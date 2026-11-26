import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { precache } from "./src/offline/precache.ts";

// The web app. No analytics and no third-party requests. In development, /api goes to apps/server (:4323) and /sync to
// apps/sync (:4322), so the session cookie and the page-body socket stay same-origin under the page's CSP.
export default defineConfig({
  plugins: [react(), precache()],
  server: { port: 4320, strictPort: true, proxy: { "/api": "http://127.0.0.1:4323", "/sync": { target: "ws://127.0.0.1:4322", ws: true } } },
  preview: { port: 4321, strictPort: true, proxy: { "/api": "http://127.0.0.1:4323", "/sync": { target: "ws://127.0.0.1:4322", ws: true } } },
});
