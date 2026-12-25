import { readFileSync } from "node:fs";

/** A text file beside the site's own. In a .ts file because Vite fills in import.meta.url only in those, for a config. */
export const text = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
