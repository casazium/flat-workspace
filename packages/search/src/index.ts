/**
 * Search's words (M1b PR 2; docs/design/m1b-workspace.md, "Search"): how text becomes words, how a query matches, and
 * the bit of a page a result shows. Pure code with no UI or database imports, used by apps/web for titles and by
 * apps/server for the index, so both decide the same way.
 */
export * from "./words.ts";
export * from "./snippet.ts";
