import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The public tools (docs/design/partner-demo.md). No analytics and no third-party requests.
export default defineConfig({ plugins: [react()], server: { port: 4320, strictPort: true }, preview: { port: 4321, strictPort: true } });
