/** How long to wait for the browser to say what became of a deletion. */
export const DELETE_WAIT_MS = 1_000;

/**
 * Deletes one IndexedDB database, and waits until it's gone, can't be deleted, or waits for another tab that has it open.
 * WebKit sometimes says none of these while another tab has it open, which left someone signing out in one of two tabs
 * on their page for good (decision 0136), so it's waited for only so long. The browser still deletes it when it can, and
 * before anything opens that name again.
 */
export function deleteIndexedDb(idb: IDBFactory | undefined, name: string, waitMs = DELETE_WAIT_MS): Promise<void> {
  if (idb === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const request = idb.deleteDatabase(name);
    const late = setTimeout(resolve, waitMs);
    request.onsuccess = request.onerror = request.onblocked = () => {
      clearTimeout(late);
      resolve();
    };
  });
}
