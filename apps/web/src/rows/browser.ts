import { PowerSyncDatabase, WASQLiteVFS } from "@powersync/web";
import { AppSchema } from "./schema.ts";
import { ApiError } from "../workspace/api.ts";
import { rowsConnector, rowsDatabaseName, rowsOf, rowsOwner, ROWS_PREFIX, type RowDb, type RowService, type TokenSource } from "./store.ts";
import { uploader } from "./upload.ts";
import { recordUnsaved } from "./writes.ts";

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
  /** Whether the session is still good, asked after an upload is refused with 401 (`sessionCheck`). */
  signedIn: () => Promise<boolean>;
  fetcher?: typeof fetch;
  /** Makes the database; tests pass a fake, since SQLite's WebAssembly doesn't run outside a browser. */
  make?: (dbFilename: string) => RowDb;
};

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

/** Asks apps/server whether the session is still good: false only for a 401, since anything else may pass. */
export const sessionCheck = (account: () => Promise<unknown>) => (): Promise<boolean> =>
  account().then(
    () => true,
    (error: unknown) => !(error instanceof ApiError && error.status === 401),
  );

export function browserRows({ origin, token, storage, idb = globalThis.indexedDB, signedIn, fetcher, make = makePowerSync }: BrowserRowsOptions): RowService {
  return {
    open: (userId, onSignedOut) => {
      const install = installId(storage);
      const name = rowsDatabaseName(userId, install);
      const db = make(name);
      const upload = uploader({
        origin,
        installId: install,
        signedIn,
        onSignedOut,
        record: (entries) => recordUnsaved((sql, params) => db.execute(sql, params), entries),
        ...(fetcher === undefined ? {} : { fetcher }),
      });
      const rows = rowsOf(db, rowsConnector(origin, token, onSignedOut, upload));
      return {
        ...rows,
        // Clearing empties the tables at once; deleting the file follows when nothing holds it open.
        clear: async () => {
          await rows.clear();
          await deleteIndexedDb(idb, name);
        },
      };
    },
    sweep: (keep) => sweepRows(idb, keep),
  };
}
