import { CopiesBusy, NotCopied, type AttachmentSource, type StoredFile } from "@workspace/editor/tiptap";
import { gatedFetch } from "../workspace/api.ts";
import { pastedOn, type PastedFiles } from "./pasted.ts";

/**
 * Where the app reads and stores attachments (M4 PR 1; decision 0060).
 *
 * People signed in read `/api/attachments/:id` with their session cookie, so the browser and the service worker load
 * them like any image; they upload to the page they're on. A read-only link's viewer has no cookie: each file is
 * fetched with the link's sync token and shown from a blob URL, released when the page closes.
 */

/** The server's limit, checked here too so a file that can't fit isn't sent. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const OFFLINE_TEXT = "You're offline. Files can be added once you reconnect.";
export const TOO_LARGE_TEXT = "Files can be at most 25 MB.";

export const attachmentUrl = (id: string) => `/api/attachments/${encodeURIComponent(id)}`;
export const SCANNER_DOWN_TEXT = "Files can't be checked for malware right now, so none can be added. Try again in a minute.";
export const SCANNING_BUSY_TEXT = "Your other files are still being checked. Add this one in a moment.";

/**
 * Reads whether the server found malware in an attachment (M7 PR 6c), or has no such file for this reader (decision
 * 0151); anything but a clear answer is an error, as when offline or signed out.
 */
async function stateOf(response: Response): Promise<{ malware: boolean; missing: boolean }> {
  if (response.status === 404) {
    // Said by our server, not by a proxy while the server restarts.
    const said = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (said?.error === "attachment not found") return { malware: false, missing: true };
  }
  if (!response.ok) throw new Error(`the server answered ${response.status}`);
  const data = (await response.json()) as { malware?: unknown };
  if (typeof data.malware !== "boolean") throw new Error("the server's answer is unclear");
  return { malware: data.malware, missing: false };
}

const isStored = (v: unknown): v is StoredFile => {
  const o = v as Partial<StoredFile> | null;
  return typeof o?.id === "string" && typeof o.name === "string" && typeof o.size === "number" && typeof o.mediaType === "string";
};

/** Why the server refused an upload, in words for the person adding the file. */
export function refusal(status: number, error: string | undefined): string {
  // The server names what it found (M7 PR 6c): a signature's name, never the file's.
  if (status === 422 && error !== undefined && /malware/i.test(error)) return `${error.charAt(0).toUpperCase()}${error.slice(1)}.`;
  if (status === 429 && error !== undefined && /being checked/i.test(error)) return SCANNING_BUSY_TEXT;
  if (status === 503 && error !== undefined && /malware/i.test(error)) return SCANNER_DOWN_TEXT;
  if (status === 413) return error !== undefined && /storage/i.test(error) ? "This workspace's storage is full." : TOO_LARGE_TEXT;
  if (status === 403) return "You can only view this page, so you can't add files to it.";
  if (status === 404) return "This page isn't available any more.";
  if (status === 401) return "Your session has ended. Sign in again to add files.";
  if (status === 503) return "This server isn't set up to store files.";
  return `The file couldn't be stored (the server answered ${status}).`;
}

export type MemberSourceOptions = { fetcher?: typeof fetch; online?: () => boolean; onError?: AttachmentSource["onError"]; pasted?: PastedFiles };

export const NO_ROOM_TO_COPY_TEXT = "This workspace's storage is full, so not everyone here may be able to open the pasted copy.";

export const TOO_LARGE_TO_COPY_TEXT = "This file is over the size limit here, so not everyone may be able to open the pasted copy.";

/** Attachments for someone signed in, on a page they may be able to edit. */
export function memberAttachments(pageId: string, { fetcher = gatedFetch, online = () => navigator.onLine !== false, onError, pasted = pastedOn(pageId) }: MemberSourceOptions = {}): AttachmentSource {
  return {
    url: attachmentUrl,
    upload: async (file) => {
      if (!online()) throw new Error(OFFLINE_TEXT);
      if (file.size > MAX_ATTACHMENT_BYTES) throw new Error(TOO_LARGE_TEXT);
      const query = new URLSearchParams({ page: pageId, name: file.name });
      let response: Response;
      try {
        response = await fetcher(`/api/attachments?${query}`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" }, body: file });
      } catch {
        throw new Error("Can't reach the server to store the file.");
      }
      const data: unknown = await response.json().catch(() => null);
      if (response.status !== 201 || !isStored(data)) throw new Error(refusal(response.status, (data as { error?: unknown } | null)?.error as string | undefined));
      return data;
    },
    copy: async (id) => {
      if (!online()) throw new Error(OFFLINE_TEXT);
      const response = await fetcher(`${attachmentUrl(id)}/copies`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ page: pageId }) });
      // Can't edit here any more, or malware: the block says what it can, and there's nothing to wait for.
      if (response.status === 403 || response.status === 422) return id;
      const data: unknown = await response.json().catch(() => null);
      const said = String((data as { error?: unknown } | null)?.error);
      // Another limit's 429 isn't the scanner's.
      if (response.status === 429 && /being checked/i.test(said)) throw new CopiesBusy(SCANNING_BUSY_TEXT);
      // Over the size limit when it isn't the storage: a server may have lowered it since the file was added.
      if (response.status === 413) throw new NotCopied(/storage/i.test(said) ? NO_ROOM_TO_COPY_TEXT : TOO_LARGE_TO_COPY_TEXT);
      if (!response.ok || !isStored(data)) throw new Error(`the server answered ${response.status}`);
      return data.id;
    },
    unfinished: pasted,
    state: async (id) => stateOf(await fetcher(`${attachmentUrl(id)}/state`, { credentials: "same-origin" })),
    ...(onError === undefined ? {} : { onError }),
  };
}

/**
 * The attachments a version in page history shows, read as that version's (decision 0159): one whose own page was
 * deleted may be on no page now, and whoever may see the version may see its files.
 */
export function versionAttachments(versionId: string, { fetcher = gatedFetch }: Pick<MemberSourceOptions, "fetcher"> = {}): AttachmentSource {
  const query = `?${new URLSearchParams({ version: versionId })}`;
  return {
    url: (id) => `${attachmentUrl(id)}${query}`,
    state: async (id) => stateOf(await fetcher(`${attachmentUrl(id)}/state${query}`, { credentials: "same-origin" })),
  };
}

/** Attachments for a read-only link's viewer: fetched with the link's token, shown from blob URLs. */
export function linkAttachments(tokens: (() => Promise<string>) & { refused?: () => void }, { fetcher = (...args) => fetch(...args), urls = URL }: { fetcher?: typeof fetch; urls?: Pick<typeof URL, "createObjectURL" | "revokeObjectURL"> } = {}): AttachmentSource & { dispose: () => void } {
  const held = new Map<string, Promise<string>>();
  const made: string[] = [];
  let disposed = false;
  const get = async (id: string, path = "") => {
    const token = await tokens();
    if (token === "") throw new Error("the link has stopped working");
    return fetcher(`${attachmentUrl(id)}${path}`, { credentials: "omit", headers: { authorization: `Bearer ${token}` } });
  };
  /** Asks once more with a new token when the one held was refused before it lapsed, as at a deploy (M7 PR 6f). */
  const fetchOnce = async (id: string, path = "") => {
    let response = await get(id, path);
    if (response.status === 401 && tokens.refused !== undefined) {
      tokens.refused();
      response = await get(id, path);
    }
    return response;
  };
  const load = async (id: string): Promise<string> => {
    const response = await fetchOnce(id);
    if (!response.ok) throw new Error(`the server answered ${response.status}`);
    const blob = await response.blob();
    if (disposed) throw new Error("closed");
    const url = urls.createObjectURL(blob);
    made.push(url);
    return url;
  };
  return {
    url: (id) => {
      let got = held.get(id);
      if (got === undefined) {
        got = load(id);
        // A failure isn't kept, so the next view of it tries again.
        got.catch(() => held.delete(id));
        held.set(id, got);
      }
      return got;
    },
    state: async (id) => stateOf(await fetchOnce(id, "/state")),
    dispose: () => {
      disposed = true;
      for (const url of made.splice(0)) urls.revokeObjectURL(url);
      held.clear();
    },
  };
}
