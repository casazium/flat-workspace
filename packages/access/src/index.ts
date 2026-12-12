/**
 * Who can see and change what, defined once (docs/design/m2-sync.md, "Who can see what"). Pure code with
 * no UI, framework or database imports: apps/server and apps/sync call it with the rows they load.
 */
export * from "./types.ts";
export * from "./verdict.ts";
export * from "./roles.ts";
export * from "./view.ts";
export * from "./pagemap.ts";
export * from "./pages.ts";
export * from "./links.ts";
export * from "./guest.ts";
export * from "./changes.ts";
export * from "./comments.ts";
export { oracleGuestRows } from "./oracle.ts";
