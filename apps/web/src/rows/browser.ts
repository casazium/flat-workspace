import { PowerSyncDatabase, WASQLiteVFS } from "@powersync/web";
import { AppSchema } from "./schema.ts";
import { ApiError } from "../workspace/api.ts";
import { ownTokens, rowsConnector, rowsDatabaseName, rowsOf, rowsOwner, ROWS_PREFIX, type RowDb, type RowService, type TokenSource } from "./store.ts";
import { uploader, type SignedIn } from "./upload.ts";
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
  /** Whose session it is now, asked after an upload is refused with 401 (`sessionCheck`). */
  signedIn: SignedIn;
  fetcher?: typeof fetch;
  /** Makes the database; tests pass a fake, since SQLite's WebAssembly doesn't run outside a browser. */
  make?: (dbFilename: string) => RowDb;
};

/** What `appleTouch` reads from the browser. */
export type DeviceHints = { userAgent?: string; maxTouchPoints?: number };

/**
 * An iPhone, iPad or iPod, however it names itself. iPads, and iPhones asked for the desktop site, say "Macintosh";
 * no Mac has a touch screen, so a "Macintosh" with more than one touch point is one of them.
 */
export function appleTouch({ userAgent = "", maxTouchPoints = 0 }: DeviceHints): boolean {
  return /iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && maxTouchPoints > 1);
}

/**
 * PowerSync's options for this device. PowerSync runs one shared worker for all tabs, except on the devices it knows
 * can't: it finds iOS by "iPhone" or "iPad" in the user agent, so a "Macintosh" iPad or iPhone got the shared worker.
 * WebKit may suspend that worker while the app is in the background, and then every query and the sync stream wait
 * until the app is restarted (found on an iPhone on 19 December 2026, docs/drills/2026-12-19-devices.md). Each tab
 * then has its own database worker, and one tab at a time syncs for all of them, as PowerSync does on iOS by default.
 */
export function powerSyncOptions(dbFilename: string, hints: DeviceHints) {
  return {
    schema: AppSchema,
    database: { dbFilename, vfs: WASQLiteVFS.IDBBatchAtomicVFS, ...(appleTouch(hints) ? { enableMultiTabs: false } : {}) },
  };
}

const makePowerSync = (dbFilename: string): RowDb =>
  new PowerSyncDatabase(powerSyncOptions(dbFilename, globalThis.navigator ?? {})) as unknown as RowDb;

/** Deletes the rows databases on this origin that aren't `keep`'s or `spared`'s, without waiting on any another tab holds open. */
export async function sweepRows(idb: IDBFactory | undefined, keep: string | null, spared: ReadonlySet<string> = new Set()): Promise<string[]> {
  const stays = (owner: string | null) => owner !== null && (owner === keep || spared.has(owner));
  if (idb === undefined || typeof idb.databases !== "function") return [];
  const names = (await idb.databases())
    .map((d) => d.name)
    .filter((n): n is string => typeof n === "string" && n.startsWith(ROWS_PREFIX) && !stays(rowsOwner(n)));
  await Promise.all(names.map((n) => deleteIndexedDb(idb, n)));
  return names;
}

/** Asks apps/server whose session it is: false only for a 401, and true when it can't say, since anything else may pass. */
export const sessionCheck = (account: () => Promise<{ user?: { id?: string } }>): SignedIn => () =>
  account().then(
    (a) => a.user?.id ?? true,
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
        userId,
        signedIn,
        onSignedOut,
        record: (entries) => recordUnsaved((sql, params) => db.execute(sql, params), entries),
        ...(fetcher === undefined ? {} : { fetcher }),
      });
      const rows = rowsOf(db, rowsConnector(origin, ownTokens(userId, token, () => onSignedOut(true)), onSignedOut, upload), userId);
      return {
        ...rows,
        // Clearing empties the tables at once; deleting the file follows when nothing holds it open.
        clear: async () => {
          await rows.clear();
          await deleteIndexedDb(idb, name);
        },
      };
    },
    remove: async (userId) => {
      if (typeof idb?.databases !== "function") return;
      const names = (await idb.databases()).flatMap((d) => (typeof d.name === "string" && rowsOwner(d.name) === userId ? [d.name] : []));
      await Promise.all(names.map((n) => deleteIndexedDb(idb, n)));
    },
    sweep: (keep, spared) => sweepRows(idb, keep, spared),
  };
}
