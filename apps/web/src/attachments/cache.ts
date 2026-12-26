import { PASTED_KEY } from "./pasted.ts";

/**
 * The service worker's copies of attachments (M4 PR 1; decision 0060), so images on pages kept on this device show
 * offline. The worker asks the network first and keeps what the server sends; the app clears the copies when the
 * person signs out, and when someone else signs in on the device.
 */

export const ATTACHMENT_CACHE = "fw-attachments";
/** Whose files the cache holds: the last person signed in while it filled. */
export const OWNER_KEY = "fw-attachments-owner";

type Caches = Pick<CacheStorage, "delete">;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const browserCaches = (): Caches | null => (typeof caches === "undefined" ? null : caches);
function browserStorage(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Deletes every kept attachment. */
export async function clearAttachmentCache(storage: Caches | null = browserCaches(), store: Store | null = browserStorage()): Promise<void> {
  store?.removeItem(OWNER_KEY);
  store?.removeItem(PASTED_KEY);
  await storage?.delete(ATTACHMENT_CACHE);
}

/**
 * When a session ends by itself: deletes the kept attachments, but not whose they were or the pasted files still to be
 * copied, which go with the page text not yet sent (decision 0160). Someone else signing in clears those.
 */
export async function dropAttachmentCopies(storage: Caches | null = browserCaches()): Promise<void> {
  await storage?.delete(ATTACHMENT_CACHE);
}

/** On sign-in: keeps the copies if they're this person's, and deletes them if they may be someone else's. */
export async function claimAttachmentCache(userId: string, storage: Caches | null = browserCaches(), store: Store | null = browserStorage()): Promise<boolean> {
  const owner = store?.getItem(OWNER_KEY) ?? null;
  if (owner === userId) return false;
  await storage?.delete(ATTACHMENT_CACHE);
  store?.removeItem(PASTED_KEY);
  store?.setItem(OWNER_KEY, userId);
  return true;
}
