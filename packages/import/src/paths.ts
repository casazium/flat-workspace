import { because, type Reason } from "./reasons.ts";
/** Path rules for untrusted import paths (design section 9). Nothing here touches the file system. */

const FORBIDDEN = /[\u0000-\u001f\u007f‪-‮⁦-⁩]/u;

export type PathResult = { ok: true; path: string; changed: boolean } | { ok: false; reason: Reason };

/** Decoded repeatedly, so %252e%252e can't hide a traversal behind one decoding pass. */
function fullyDecoded(value: string): string {
  let current = value;
  for (let i = 0; i < 5; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      next = current.replace(/%([0-9a-f]{2})/gi, (match, hex: string) => {
        const code = Number.parseInt(hex, 16);
        return code < 0x80 ? String.fromCharCode(code) : match;
      });
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

export function normalizeImportPath(raw: string): PathResult {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, reason: because("path-empty") };
  if (!raw.isWellFormed()) return { ok: false, reason: because("path-not-unicode") };
  const decoded = fullyDecoded(raw);
  if (FORBIDDEN.test(raw) || FORBIDDEN.test(decoded)) return { ok: false, reason: because("path-control-characters") };
  const slashed = raw.replaceAll("\\", "/");
  const decodedSlashed = decoded.replaceAll("\\", "/");
  for (const form of [slashed, decodedSlashed]) {
    if (form.startsWith("/") || /^[a-z]:/i.test(form)) return { ok: false, reason: because("path-absolute") };
    if (form.split("/").includes("..")) return { ok: false, reason: because("path-escapes") };
  }
  const segments = slashed.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0) return { ok: false, reason: because("path-empty") };
  const path = segments.join("/").normalize("NFC");
  return { ok: true, path, changed: path !== raw };
}

export const dirname = (path: string): string => {
  const at = path.lastIndexOf("/");
  return at === -1 ? "" : path.slice(0, at);
};

export const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** Whether an address names a picture, document or recording: `plan.pdf`, not `plan`, `plan.md` or a page called `Node.js`. */
export const namesFile = (address: string): boolean =>
  /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|tiff?|heic|ico|pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|txt|epub|zip|gz|7z|mp[34]|m4[av]|wav|ogg|flac|mov|webm|mkv|avi)$/i.test(address.replace(/[?#].*$/s, "").trim());

/** File name without its last extension; a dotfile keeps its name. */
export const stem = (path: string): string => {
  const base = basename(path);
  const at = base.lastIndexOf(".");
  return at <= 0 ? base : base.slice(0, at);
};

export const extension = (path: string): string => {
  const base = basename(path);
  const at = base.lastIndexOf(".");
  return at <= 0 ? "" : base.slice(at + 1).toLowerCase();
};

export const joinPath = (dir: string, relative: string): string => (dir === "" ? relative : `${dir}/${relative}`);
