import type { AbstractPowerSyncDatabase, PowerSyncBackendConnector, SyncStatus } from "@powersync/common";
import { ApiError } from "../workspace/api.ts";
import { commentWrites, readComments, type CommentWrites } from "./comments.ts";
import { databaseWrites, readDatabases, type DatabaseWrites } from "./databases.ts";
import { favoriteWrites, readFavorites, type FavoriteWrites } from "./favorites.ts";
import { notificationWrites, readNotifications, type NotificationWrites } from "./notifications.ts";
import { readRows, type GetAll, type RowReads } from "./queries.ts";
import { SYNCED_TABLES } from "./schema.ts";
import { mayBeFor } from "./token.ts";
import { dismissUnsaved, linkWrites, memberWrites, pageWrites, readQueue, shareWrites, workspaceWrites, type LinkWrites, type MemberWrites, type PageWrites, type ShareWrites, type Unsaved, type WorkspaceWrites, type WriteDb } from "./writes.ts";

/**
 * The device's synced rows for one signed-in user (M2 PR 10a; docs/design/m2-sync.md, "The client"). Pages are
 * written here and reach apps/server through PowerSync's upload queue (10b; writes.ts and upload.ts).
 */
export type Rows = RowReads &
  ReturnType<typeof readDatabases> &
  ReturnType<typeof readComments> &
  ReturnType<typeof readNotifications> &
  ReturnType<typeof readFavorites> & {
  /** Whether a full sync has completed on this device, ever. Until then an empty list means "not here yet". */
  synced: () => boolean;
  /** Called after any synced table changes. Returns the unsubscribe. */
  onChange: (listener: () => void) => () => void;
  /**
   * Called each time a full sync completes. `now`: whether it completed since the rows were opened. PowerSync reads when
   * an earlier visit's did only after opening, which is told of too, since `synced` is true from then. Returns the
   * unsubscribe.
   */
  onSynced: (listener: (now: boolean) => void) => () => void;
  /** Creates, renames, trashes and restores pages on the device; each change is queued for the server. */
  writes: PageWrites;
  /** Changes roles and removes people; each change is queued for the server (M2 PR 11a). */
  memberWrites: MemberWrites;
  /** Shares pages with people and stops sharing them; each change is queued for the server (M2 PR 11b). */
  shareWrites: ShareWrites;
  /** Makes and revokes read-only links; each change is queued for the server (M2 PR 12c). */
  linkWrites: LinkWrites;
  /** Switches links on and off for a workspace (M2 PR 12d). */
  workspaceWrites: WorkspaceWrites;
  /** Makes databases, their rows, properties and cells (M3 PR 3); each change is queued for the server. */
  databaseWrites: DatabaseWrites;
  /** Starts threads, replies, edits, deletes and resolves comments (M5 PR 1); each change is queued for the server. */
  commentWrites: CommentWrites;
  /** Marks the reader's notifications read (M5 PR 2); each change is queued for the server. */
  notificationWrites: NotificationWrites;
  /** Stars, moves and unstars pages for the reader (M1b PR 1); each change is queued for the server. */
  favoriteWrites: FavoriteWrites;
  /** Pages created here whose creation hasn't reached the server yet. */
  creating: () => Promise<Set<string>>;
  /** Pages restored here whose restore hasn't reached the server yet. */
  restoring: () => Promise<Set<string>>;
  /** How many changes are waiting to upload. */
  unsent: () => Promise<number>;
  /** The first of them, for the "This device" screen (M1b PR 1). */
  waiting: () => Promise<Unsaved[]>;
  /** Changes the server refused: the "couldn't save" list. */
  unsaved: () => Promise<Unsaved[]>;
  /** Takes one entry off the "couldn't save" list. */
  dismiss: (id: string) => Promise<void>;
  /** Disconnects and deletes this user's local database: for signing out. */
  clear: () => Promise<void>;
  /** Disconnects and closes, keeping the data: for leaving the workspace screen. */
  close: () => Promise<void>;
};

/**
 * Called when apps/server says this person's session is over: with true when someone else is signed in on this browser
 * instead (decision 0121).
 */
export type OnSignedOut = (someoneElse?: boolean) => void;
/** Opens the rows of one user. */
export type OpenRows = (userId: string, onSignedOut: OnSignedOut) => Rows;

/**
 * The rows service: `open` a user's rows, and `sweep` away every user's rows database but `keep`'s and those of
 * `spared`, whose changes still wait to upload. Deleting can wait on a database another tab or PowerSync's shared worker still has open; the request then
 * waits, and the next sweep asks again. `remove` deletes one user's.
 */
export type RowService = { open: OpenRows; sweep: (keep: string | null, spared?: ReadonlySet<string>) => Promise<string[]>; remove: (userId: string) => Promise<void> };

/** The user a rows database belongs to, from its name; null for a name that isn't one. */
export function rowsOwner(name: string): string | null {
  if (!name.startsWith(ROWS_PREFIX)) return null;
  const parts = name.slice(ROWS_PREFIX.length).split(":");
  if (parts.length !== 2) return null;
  try {
    return decodeURIComponent(parts[0]!);
  } catch {
    return null;
  }
}

/** The slice of PowerSync's database these rows use, so tests can drive a fake. */
export type RowDb = Pick<AbstractPowerSyncDatabase, "connect" | "disconnect" | "disconnectAndClear" | "close" | "onChangeWithCallback" | "registerListener" | "currentStatus" | "execute"> &
  WriteDb & {
    getAll: GetAll;
  };

/** What a change notice covers: the synced tables, the "couldn't save" list, and the upload queue. */
// `formula_chain` isn't watched: only writes read it, and nothing on screen changes with it.
export const WATCHED_TABLES: readonly string[] = [...SYNCED_TABLES, "unsaved", "ps_crud"];

/** PowerSync's device database is named per user and per install of the app (decision 0006, condition 5). */
export const ROWS_PREFIX = "fw-rows:";
export const rowsDatabaseName = (userId: string, install: string): string => `${ROWS_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(install)}.sqlite`;

/** A PowerSync token from apps/server; null when the account is signed out (401), so the connector stops asking. */
export type TokenSource = () => Promise<{ token: string; expiresAt: string }>;

/**
 * Tokens for one person's rows only (decision 0121). The browser has one session, so once someone else signs in, a tab
 * still showing the last person would otherwise fetch the new person's rows into theirs. `someoneElse` hears of it.
 */
export const ownTokens = (userId: string, token: TokenSource, someoneElse: () => void): TokenSource => async () => {
  const made = await token();
  if (!mayBeFor(made.token, userId)) {
    someoneElse();
    throw new Error("someone else is signed in on this browser");
  }
  return made;
};

/** Talks to PowerSync on the app's own origin; `upload` sends the queue to apps/server (upload.ts). */
export function rowsConnector(origin: string, token: TokenSource, onSignedOut: () => void, upload: PowerSyncBackendConnector["uploadData"]): PowerSyncBackendConnector {
  return {
    async fetchCredentials() {
      try {
        const { token: value, expiresAt } = await token();
        const expires = new Date(expiresAt);
        // Without a usable expiry PowerSync asks again when the token is refused, rather than on a schedule.
        return { endpoint: `${origin}/powersync`, token: value, ...(Number.isNaN(expires.getTime()) ? {} : { expiresAt: expires }) };
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) onSignedOut();
        // PowerSync retries; with no credentials it stays offline and the device's rows still show.
        return null;
      }
    },
    uploadData: upload,
  };
}

/**
 * Wraps a PowerSync database: reads, change and sync notices, and how it is put away. Connects at once. `opened`: when
 * that was, in whole seconds, as PowerSync keeps the time of a sync.
 */
export function rowsOf(db: RowDb, connector: PowerSyncBackendConnector, opened = Math.floor(Date.now() / 1000) * 1000): Rows {
  const changed = new Set<() => void>();
  const synced = new Set<(now: boolean) => void>();
  let lastSync = db.currentStatus.lastSyncedAt?.getTime() ?? null;
  const notify = (set: Set<() => void>) => {
    for (const listener of [...set]) listener();
  };
  const notifySynced = (now: boolean) => {
    for (const listener of [...synced]) listener(now);
  };
  const stopChanges = db.onChangeWithCallback({ onChange: () => notify(changed) }, { tables: [...WATCHED_TABLES], throttleMs: 30 });
  const stopStatus = db.registerListener({
    statusChanged: (status: SyncStatus) => {
      // A sync is complete when its checkpoint has been applied: PowerSync then moves lastSyncedAt on.
      const at = status.lastSyncedAt?.getTime() ?? null;
      if (at !== null && at !== lastSync && status.hasSynced === true && status.dataFlowStatus.downloading !== true) {
        lastSync = at;
        // Not by being connected: another tab's sync is told of here too, as its connection is shared.
        notifySynced(at >= opened);
      }
    },
  });
  void db.connect(connector, { crudUploadThrottleMs: 0, retryDelayMs: 1_000 }).catch(() => {
    // Connecting retries by itself; a failure here leaves the device's rows readable.
  });
  const subscribe = <L>(set: Set<L>) => (listener: L) => {
    set.add(listener);
    return () => void set.delete(listener);
  };
  const putAway = async (work: () => Promise<void>) => {
    stopChanges();
    stopStatus();
    changed.clear();
    synced.clear();
    await work();
  };
  // Called on the database: PowerSync's methods need it as `this`.
  const getAll: GetAll = (sql, params) => db.getAll(sql, params);
  return {
    ...readRows(getAll),
    ...readDatabases(getAll),
    ...readComments(getAll),
    ...readNotifications(getAll),
    ...readFavorites(getAll),
    ...readQueue(getAll),
    writes: pageWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    memberWrites: memberWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    shareWrites: shareWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    linkWrites: linkWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    workspaceWrites: workspaceWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    databaseWrites: databaseWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    commentWrites: commentWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    notificationWrites: notificationWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    favoriteWrites: favoriteWrites({ writeTransaction: (work) => db.writeTransaction(work) }),
    dismiss: (id) => dismissUnsaved((sql, params) => db.execute(sql, params), id),
    synced: () => db.currentStatus.hasSynced === true,
    onChange: subscribe(changed),
    onSynced: subscribe(synced),
    clear: () =>
      putAway(async () => {
        await db.disconnectAndClear();
        await db.close();
      }),
    close: () =>
      putAway(async () => {
        await db.disconnect();
        await db.close();
      }),
  };
}
