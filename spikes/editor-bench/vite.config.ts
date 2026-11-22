import { defineConfig } from "vite";

// Production build served by `vite preview`, so measurements include minification, not dev transforms.
export default defineConfig({
  build: { target: "es2022", sourcemap: false },
  preview: { port: 4317, strictPort: true },
});
