import { extension } from "../paths.ts";

/**
 * Files operating systems and archivers add on their own, and folders a computer hides. They're left out and listed, so
 * they neither count as content nor show as failures; the CLI's folder reader, the ZIP reader and dropped folders share
 * these rules.
 */
export type Ignored = { path: string; why: "system file" | "hidden folder" | "link" | "too large" | "not a file" };

const SYSTEM_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

export const isSystem = (name: string, isDirectory: boolean): boolean => name.startsWith("._") || (isDirectory ? name === "__MACOSX" : SYSTEM_FILES.has(name.toLowerCase()));

/** Whether any part of a slash-separated path is noise: the last part is the file, the rest are folders. */
export function isNoisePath(path: string): boolean {
  const parts = path.split("/").filter((p) => p !== "");
  return parts.some((part, i) => isSystem(part, i < parts.length - 1));
}

/** What a page shows. Kept in a hidden folder too, so its page still has it; one no page shows is left out as any is. */
const SHOWN = new Set(
  [
    "png jpg jpeg gif webp avif bmp svg heic tif tiff ico psd eps",
    "mp3 m4a wav ogg opus flac aac aif aiff wma mp4 m4v mov webm mkv avi mpg mpeg wmv",
    "pdf txt rtf doc docx xls xlsx ppt pptx odt ods odp key pages numbers epub zip",
  ].flatMap((some) => some.split(" ")),
);
/** A path's folders and file, as the importer will read it: some ZIPs are written with `\`, or start with `./`. */
export const partsOf = (path: string): string[] => path.split(/[\\/]/).filter((p) => p !== "" && p !== ".");
const isHiddenName = (name: string) => name.startsWith(".") && name !== "..";

/**
 * The outermost hidden folder a file is in, or null (decision 0167). People don't see these folders, and one may hold
 * what they deleted, or a program's own files. `chosen`: the path starts with a folder someone picked themselves, which
 * is theirs to bring whatever its name.
 */
export function hiddenFolder(path: string, chosen: boolean): string | null {
  const parts = partsOf(path);
  const at = parts.findIndex((part, i) => i < parts.length - 1 && i >= (chosen ? 1 : 0) && isHiddenName(part));
  return at === -1 ? null : parts.slice(0, at + 1).join("/");
}

/** Which files stay behind for being in a hidden folder. Each such folder is listed once, however much is in it. */
export class HiddenFolders {
  private readonly ignored: Ignored[];
  private readonly listed = new Set<string>();

  constructor(ignored: Ignored[]) {
    this.ignored = ignored;
  }

  leaves(path: string, chosen: boolean): boolean {
    const folder = hiddenFolder(path, chosen);
    if (folder === null || SHOWN.has(extension(path))) return false;
    if (!this.listed.has(folder)) {
      this.listed.add(folder);
      this.ignored.push({ path: folder, why: "hidden folder" });
    }
    return true;
  }
}
