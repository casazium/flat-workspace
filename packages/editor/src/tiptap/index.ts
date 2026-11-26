/**
 * The TipTap wrapper (decision 0005): extensions generated from our schema and the mount that validates a body before
 * loading it. A separate entry point, so packages that only store, sync or import documents never load TipTap.
 */
export { schemaExtensions } from "./extensions.ts";
export { mountEditor, type MountOptions } from "./mount.ts";
