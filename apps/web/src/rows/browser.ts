import { PowerSyncDatabase, WASQLiteVFS } from "@powersync/web";
import { AppSchema } from "./schema.ts";
import { rowsConnector, rowsDatabaseName, rowsOf, rowsOwner, ROWS_PREFIX, type RowDb, type RowService, type TokenSource } from "./store.ts";

/**
 * PowerSync's database in the browser (M2 PR 10a). SQLite runs in a worker on IndexedDB storage
 * (`IDBBatchAtomicVFS`, decision 0017): the origin-private file system is faster but waits on the iOS checks.
 */
export const INSTALL_KEY = "fw1:install";

type Store = Pick<Storage, "getItem" | "setItem">;

/** A random id for this browser profile's install of the app, made once and kept. */
export function installId(storage: Store | undefined, random: () => string = () => crypto.randomUUID()): string {
  try {
    const known = storage?.getItem(INSTALL_KEY);
    if (typeof known === "string" && known !== "") return known;
    const made = random();
    storage?.setItem(INSTALL_KEY, made);
    return made;
  } catch {
    // Without storage the name still separates users; it just won't survive the tab.
    return "no-storage";
  }
}

/** Deletes one IndexedDB database and waits until it is gone (or can't be deleted). */
export function deleteIndexedDb(idb: IDBFactory | undefined, name: string): Promise<void> {
  if (idb === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

export type BrowserRowsOptions = {
  origin: string;
  token: TokenSource;
  storage: Store | undefined;
  idb?: IDBFactory | undefined;
  /** Makes the database; tests pass a fake, since SQLite's WebAssembly doesn't run outside a browser. */
  make?: (dbFilename: string) => RowDb;
  /** The page, told when it goes and when it comes back from the back-forward cache; `reload` loads it afresh. */
  page?: PageEvents | undefined;
  reload?: () => void;
};

type PageEvents = {
  addEventListener(type: "pagehide" | "pageshow", listener: (event: { persisted?: boolean }) => void): void;
  removeEventListener(type: "pagehide" | "pageshow", listener: (event: { persisted?: boolean }) => void): void;
};
const windowPage = (): PageEvents | undefined => (typeof window === "undefined" ? undefined : window);

const makePowerSync = (dbFilename: string): RowDb =>
  new PowerSyncDatabase({ schema: AppSchema, database: { dbFilename, vfs: WASQLiteVFS.IDBBatchAtomicVFS } }) as unknown as RowDb;

/** Deletes the rows databases on this origin that aren't `keep`'s, without waiting on any another tab holds open. */
export async function sweepRows(idb: IDBFactory | undefined, keep: string | null): Promise<string[]> {
  if (idb === undefined || typeof idb.databases !== "function") return [];
  const names = (await idb.databases())
    .map((d) => d.name)
    .filter((n): n is string => typeof n === "string" && n.startsWith(ROWS_PREFIX) && (keep === null || rowsOwner(n) !== keep));
  await Promise.all(names.map((n) => deleteIndexedDb(idb, n)));
  return names;
}

export function browserRows({ origin, token, storage, idb = globalThis.indexedDB, make = makePowerSync, page = windowPage(), reload = () => location.reload() }: BrowserRowsOptions): RowService {
  return {
    open: (userId, onSignedOut) => {
      const name = rowsDatabaseName(userId, installId(storage));
      const rows = rowsOf(make(name), rowsConnector(origin, token, onSignedOut));
      // The database closes as the page goes. A page reloaded or left in the same tab otherwise keeps its worker's hold
      // on the file for a while (WebKit on Linux, as CI runs it), and the next page's database waits on it without end.
      // A page brought back from the back-forward cache then has no database, so it loads afresh.
      let closing: Promise<void> | null = null;
      const shut = () => (closing ??= rows.close());
      const hide = () => void shut().catch(() => {});
      const show = (event: { persisted?: boolean }) => {
        if (event.persisted === true && closing !== null) reload();
      };
      page?.addEventListener("pagehide", hide);
      page?.addEventListener("pageshow", show);
      const release = () => {
        page?.removeEventListener("pagehide", hide);
        page?.removeEventListener("pageshow", show);
      };
      return {
        ...rows,
        // Clearing empties the tables at once; deleting the file follows when nothing holds it open.
        clear: async () => {
          release();
          await rows.clear();
          await deleteIndexedDb(idb, name);
        },
        close: async () => {
          release();
          await shut();
        },
      };
    },
    sweep: (keep) => sweepRows(idb, keep),
  };
}
