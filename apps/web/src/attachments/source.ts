import type { AttachmentSource, StoredFile } from "@workspace/editor/tiptap";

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

const isStored = (v: unknown): v is StoredFile => {
  const o = v as Partial<StoredFile> | null;
  return typeof o?.id === "string" && typeof o.name === "string" && typeof o.size === "number" && typeof o.mediaType === "string";
};

/** Why the server refused an upload, in words for the person adding the file. */
function refusal(status: number, error: string | undefined): string {
  if (status === 413) return error !== undefined && /storage/i.test(error) ? "This workspace's storage is full." : TOO_LARGE_TEXT;
  if (status === 403) return "You can only view this page, so you can't add files to it.";
  if (status === 404) return "This page isn't available any more.";
  if (status === 401) return "Your session has ended. Sign in again to add files.";
  if (status === 503) return "This server isn't set up to store files.";
  return `The file couldn't be stored (the server answered ${status}).`;
}

export type MemberSourceOptions = { fetcher?: typeof fetch; online?: () => boolean; onError?: (message: string, file: File) => void };

/** Attachments for someone signed in, on a page they may be able to edit. */
export function memberAttachments(pageId: string, { fetcher = (...args) => fetch(...args), online = () => navigator.onLine !== false, onError }: MemberSourceOptions = {}): AttachmentSource {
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
    ...(onError === undefined ? {} : { onError }),
  };
}

/** Attachments for a read-only link's viewer: fetched with the link's token, shown from blob URLs. */
export function linkAttachments(tokens: (() => Promise<string>) & { refused?: () => void }, { fetcher = (...args) => fetch(...args), urls = URL }: { fetcher?: typeof fetch; urls?: Pick<typeof URL, "createObjectURL" | "revokeObjectURL"> } = {}): AttachmentSource & { dispose: () => void } {
  const held = new Map<string, Promise<string>>();
  const made: string[] = [];
  let disposed = false;
  const get = async (id: string) => {
    const token = await tokens();
    if (token === "") throw new Error("the link has stopped working");
    return fetcher(attachmentUrl(id), { credentials: "omit", headers: { authorization: `Bearer ${token}` } });
  };
  const load = async (id: string): Promise<string> => {
    let response = await get(id);
    // A token refused before it lapsed, as when the keys change at a deploy (M7 PR 6f): once more with a new one.
    if (response.status === 401 && tokens.refused !== undefined) {
      tokens.refused();
      response = await get(id);
    }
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
    dispose: () => {
      disposed = true;
      for (const url of made.splice(0)) urls.revokeObjectURL(url);
      held.clear();
    },
  };
}
