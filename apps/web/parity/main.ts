import { importFiles } from "@workspace/import/browser";

/**
 * The parity harness (docs/design/import-check.md, section 2): runs files through the browser importer and returns the
 * bundle as JSON, for parity.spec.ts to compare with Node's. Files arrive as base64, since bytes don't cross
 * Playwright's evaluate.
 */
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

Object.assign(window, {
  runImport: async (files: { path: string; base64: string }[]): Promise<string> =>
    JSON.stringify(await importFiles(files.map((f) => ({ path: f.path, bytes: fromBase64(f.base64) })))),
});
document.body.dataset["ready"] = "true";
