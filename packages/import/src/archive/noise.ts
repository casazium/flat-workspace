/**
 * Files operating systems and archivers add on their own. They're left out and listed, so they neither count as
 * content nor show as failures; the CLI's folder reader, the ZIP reader and dropped folders share this rule.
 */
export type Ignored = { path: string; why: "system file" | "link" | "too large" | "not a file" };

const SYSTEM_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

export const isSystem = (name: string, isDirectory: boolean): boolean => name.startsWith("._") || (isDirectory ? name === "__MACOSX" : SYSTEM_FILES.has(name.toLowerCase()));

/** Whether any part of a slash-separated path is noise: the last part is the file, the rest are folders. */
export function isNoisePath(path: string): boolean {
  const parts = path.split("/").filter((p) => p !== "");
  return parts.some((part, i) => isSystem(part, i < parts.length - 1));
}
