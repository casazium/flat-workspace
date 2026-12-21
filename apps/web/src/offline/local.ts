import { BODY, schema, yDocToDoc } from "@workspace/editor";
import { DOMSerializer } from "prosemirror-model";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";

/**
 * The local copy of page bodies (M1 plan, step 8): each page's Yjs body is kept in IndexedDB, so a page opens at once
 * and edits made offline wait there until the server takes them. Copies are named by user, schema fingerprint and page:
 * signing out deletes a user's copies, and copies made under another schema are deleted rather than mounted.
 */
export const LOCAL_PREFIX = "fw1:";
export const localName = (userId: string, schema: string, pageId: string): string => `${LOCAL_PREFIX}${encodeURIComponent(userId)}:${schema}:${encodeURIComponent(pageId)}`;

export type LocalCopy = { clear: () => Promise<void>; destroy: () => Promise<void> };
/** Opens (or creates) the local copy named `name` and loads it into `doc`; null when IndexedDB isn't usable. */
export type OpenLocal = (name: string, doc: Y.Doc) => Promise<LocalCopy | null>;
/**
 * Who was signed in last on this device, so the workspace can open offline (M2 PR 10a). Their pages and workspaces are
 * in their own synced-rows database, not here.
 */
/** `features`: what the server said it can do, for offline. */
export type Snapshot = { user: { id: string; name: string }; features?: readonly string[] };
export type LocalServices = {
  open: OpenLocal;
  purge: (match: (name: string) => boolean) => Promise<string[]>;
  remember: (snapshot: Snapshot) => void;
  recall: () => Snapshot | null;
  forget: () => void;
  /** The workspace this user opened last on this device, or the one an invite just joined. */
  lastWorkspace: (userId: string) => string | null;
  /** Remembers the workspace for this user; with no user (an invite just joined), for whoever opens the app next. */
  rememberWorkspace: (userId: string | null, id: string) => void;
  /**
   * Marks a page copy as holding edits the server hasn't saved, or clears the mark (M2 PR 13d). The first mark's time
   * is kept, so a copy is spared for SPARE_UNSENT_DAYS from its oldest unsaved edit.
   */
  markUnsent: (name: string, unsent: boolean, now?: number) => void;
  /** Every marked copy's name, with the time it was marked (NaN for a mark that can't be read). */
  unsentCopies: () => Map<string, number>;
  /** The pages this person opened last in this workspace, newest first, at most MAX_RECENT (M1b PR 2, search). */
  recent?: (userId: string, workspaceId: string) => string[];
  /** Puts a page first among the person's recent pages in the workspace. */
  rememberRecent?: (userId: string, workspaceId: string, pageId: string) => void;
  /** Deletes everyone's recent pages but `keep`'s, wherever the device's rows of other people go; null deletes all. */
  forgetRecent?: (keep: string | null) => void;
  /**
   * Notes that a person's rows hold changes still waiting to upload, or clears the note (decision 0121). Told on every
   * change to the rows, so it's written at most once a day: the time says when they were last seen waiting.
   */
  markRowsUnsent: (userId: string, unsent: boolean, now?: number) => void;
  /** Everyone whose rows hold such changes, with that time (NaN for a note that can't be read). */
  unsentRows: () => Map<string, number>;
  /**
   * Notes, before anything is asked of the server, that a person chose to sign out or delete their account, or takes
   * the note back if it was refused (decision 0121). If the app dies before the device is cleared, the next load
   * finishes it (`finishDiscards`) rather than take it for a session that ended by itself, and keep their changes.
   */
  markDiscard: (userId: string, discard: boolean) => void;
  discards: () => string[];
};

/** How long another person's page copy with unsaved edits, or rows with changes to upload, outlive a sign-in by someone else. */
export const SPARE_UNSENT_DAYS = 30;
const DAY_MS = 86_400_000;

export const LOAD_TIMEOUT_MS = 3_000;

/** Deletes one database and waits until it is gone (or can't be deleted). */
function deleteDatabase(idb: IDBFactory, name: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const request = idb.deleteDatabase(name);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

type Persistence = { whenSynced: Promise<unknown>; destroy: () => Promise<unknown> };
export type LocalOptions = { timeoutMs?: number; create?: (name: string, doc: Y.Doc) => Persistence };

export function makeOpenLocal({ timeoutMs = LOAD_TIMEOUT_MS, create = (name, doc) => new IndexeddbPersistence(name, doc) }: LocalOptions = {}): OpenLocal {
  return async (name, doc) => {
    if (typeof indexedDB === "undefined") return null;
    let persistence: Persistence;
    try {
      persistence = create(name, doc);
    } catch {
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loaded = await Promise.race([persistence.whenSynced.then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), timeoutMs)))]);
    clearTimeout(timer);
    if (!loaded) {
      // A copy that won't load in time is no use for opening at once; the server's copy is the truth anyway.
      await persistence.destroy();
      return null;
    }
    return {
      // y-indexeddb's clearData doesn't wait for the deletion, so close the copy and delete it here.
      clear: async () => {
        await persistence.destroy();
        await deleteDatabase(indexedDB, name);
      },
      destroy: async () => void (await persistence.destroy()),
    };
  };
}

export const openIndexedDb: OpenLocal = makeOpenLocal();

/** Deletes every local copy whose name matches, and returns their names. */
export async function purgeLocal(match: (name: string) => boolean, idb: IDBFactory | undefined = globalThis.indexedDB): Promise<string[]> {
  if (idb === undefined || typeof idb.databases !== "function") return [];
  const names = (await idb.databases()).map((d) => d.name).filter((n): n is string => typeof n === "string" && n.startsWith(LOCAL_PREFIX) && match(n));
  await Promise.all(names.map((n) => deleteDatabase(idb, n)));
  return names;
}

export const ofUser = (userId: string) => (name: string) => name.startsWith(`${LOCAL_PREFIX}${encodeURIComponent(userId)}:`);
/** The page a local copy's name is for, or null if the name isn't one of ours. */
export function pageOfName(name: string): string | null {
  if (!name.startsWith(LOCAL_PREFIX)) return null;
  const parts = name.slice(LOCAL_PREFIX.length).split(":");
  if (parts.length !== 3 || parts[2] === "") return null;
  try {
    return decodeURIComponent(parts[2]!);
  } catch {
    return null;
  }
}
/** This user's copies of pages not in `keep`: what reconciliation deletes (M2 PR 10a). */
export const ofUserNotIn = (userId: string, keep: ReadonlySet<string>) => {
  const mine = ofUser(userId);
  return (name: string) => {
    if (!mine(name)) return false;
    const page = pageOfName(name);
    return page === null || !keep.has(page);
  };
};
export const notSchema = (fingerprint: string) => (name: string) => name.slice(LOCAL_PREFIX.length).split(":")[1] !== fingerprint;
/** This user's copies holding edits the server hasn't saved, whichever version of the app made them. */
export const unsentOf = (local: Pick<LocalServices, "unsentCopies">, userId: string): string[] => [...local.unsentCopies().keys()].filter(ofUser(userId));
/** Those of one page made under another schema than `name`'s, the copy the app keeps of it now. */
export function olderUnsent(local: Pick<LocalServices, "unsentCopies">, userId: string, name: string): string[] {
  const fingerprint = name.slice(LOCAL_PREFIX.length).split(":")[1]!;
  return unsentOf(local, userId).filter((n) => pageOfName(n) === pageOfName(name) && notSchema(fingerprint)(n));
}

/**
 * Takes a copy made under another schema into `doc`, if what it says is valid under this one. A new version of the app
 * may have a new schema, and deleting the old copies then would lose edits made offline before it. Returns the text
 * for the person where the copy can't be taken, and null where it was or held nothing.
 */
export function takeOver(doc: Y.Doc, old: Y.Doc): string | null {
  const both = new Y.Doc();
  try {
    for (const from of [doc, old]) Y.applyUpdate(both, Y.encodeStateAsUpdate(from));
    if (isValidBody(both)) {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(old), "older");
      return null;
    }
  } finally {
    both.destroy();
  }
  const text = recoverText(old);
  return text.trim() === "" ? null : text;
}

export const SNAPSHOT_KEY = `${LOCAL_PREFIX}user`;
/** M1's snapshot held one workspace's page list; it is deleted on sight. */
export const OLD_SNAPSHOT_KEY = `${LOCAL_PREFIX}snapshot`;
export const WORKSPACE_KEY = `${LOCAL_PREFIX}workspace`;
export const workspaceKey = (userId: string) => `${WORKSPACE_KEY}:${encodeURIComponent(userId)}`;
export const UNSENT_KEY = `${LOCAL_PREFIX}unsent:`;
export const RECENT_KEY = `${LOCAL_PREFIX}recent:`;
export const UNSENT_ROWS_KEY = `${LOCAL_PREFIX}unsent-rows:`;
export const DISCARD_KEY = `${LOCAL_PREFIX}discard:`;
/** Where versions before decision 0121 named one person whose rows to keep; read once, into notes of their own. */
export const OLD_ROWS_KEYS = [`${LOCAL_PREFIX}keep-rows`, `${LOCAL_PREFIX}unsent-rows`] as const;
export const recentKey = (userId: string, workspaceId: string) => `${RECENT_KEY}${encodeURIComponent(userId)}:${encodeURIComponent(workspaceId)}`;
/** Who was signed in last, from what SNAPSHOT_KEY holds; null for nothing or anything unreadable. */
export function readSnapshot(raw: string | null): Snapshot | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Snapshot;
    if (typeof value?.user?.id !== "string" || value.user.id === "" || typeof value.user.name !== "string") return null;
    const features: unknown = value.features;
    return { user: { id: value.user.id, name: value.user.name }, ...(Array.isArray(features) ? { features: features.filter((f) => typeof f === "string") } : {}) };
  } catch {
    return null;
  }
}
/** Pages kept as recent, per person and workspace. */
export const MAX_RECENT = 20;

/** The snapshot kept in localStorage. Storage may be missing or full; then the workspace just needs the network. */
export function storageSnapshots(
  storage: (Pick<Storage, "getItem" | "setItem" | "removeItem"> & Partial<Pick<Storage, "key" | "length">>) | undefined,
): Pick<LocalServices, "remember" | "recall" | "forget" | "lastWorkspace" | "rememberWorkspace" | "markUnsent" | "unsentCopies" | "markRowsUnsent" | "unsentRows" | "markDiscard" | "discards"> &
  Required<Pick<LocalServices, "recent" | "rememberRecent" | "forgetRecent">> {
  const get = (key: string): string | null => {
    try {
      return storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const set = (key: string, value: string | null) => {
    try {
      if (value === null) storage?.removeItem(key);
      else storage?.setItem(key, value);
    } catch {
      // Full or blocked storage: opening offline, or opening the same workspace again, won't work; nothing else changes.
    }
  };
  const keys = (): string[] => {
    try {
      const found: string[] = [];
      for (let i = 0; i < (storage?.length ?? 0); i++) {
        const key = storage?.key?.(i);
        if (typeof key === "string") found.push(key);
      }
      return found;
    } catch {
      return [];
    }
  };
  const recent = (userId: string, workspaceId: string): string[] => {
    try {
      const value: unknown = JSON.parse(get(recentKey(userId, workspaceId)) ?? "[]");
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").slice(0, MAX_RECENT) : [];
    } catch {
      return [];
    }
  };
  /** The people named by keys starting with `prefix`, each with what its key holds. */
  const peopleOf = (prefix: string): Array<[string, string | null]> =>
    keys().flatMap((key): Array<[string, string | null]> => {
      if (!key.startsWith(prefix)) return [];
      try {
        return [[decodeURIComponent(key.slice(prefix.length)), get(key)]];
      } catch {
        // Not a name of ours.
        return [];
      }
    });
  const markRowsUnsent = (userId: string, unsent: boolean, now = Date.now()) => {
    if (userId === "") return;
    const key = UNSENT_ROWS_KEY + encodeURIComponent(userId);
    const noted = get(key);
    if (!unsent) return noted === null ? undefined : set(key, null);
    const age = now - Number(noted ?? NaN);
    if (!(age >= 0 && age < DAY_MS)) set(key, String(now));
  };
  const readOldRowsKeys = () => {
    for (const key of OLD_ROWS_KEYS) {
      const userId = get(key);
      if (userId === null) continue;
      markRowsUnsent(userId, true);
      set(key, null);
    }
  };
  return {
    recent,
    rememberRecent: (userId, workspaceId, pageId) => {
      const now = recent(userId, workspaceId);
      if (now[0] === pageId) return;
      set(recentKey(userId, workspaceId), JSON.stringify([pageId, ...now.filter((id) => id !== pageId)].slice(0, MAX_RECENT)));
    },
    forgetRecent: (keep) => {
      const kept = keep === null ? null : `${RECENT_KEY}${encodeURIComponent(keep)}:`;
      for (const key of keys()) if (key.startsWith(RECENT_KEY) && (kept === null || !key.startsWith(kept))) set(key, null);
    },
    markUnsent: (name, unsent, now = Date.now()) => {
      const key = UNSENT_KEY + name;
      if (!unsent) return set(key, null);
      // One write per copy, not one per keystroke: the first unsaved edit's time is what counts.
      if (get(key) === null) set(key, String(now));
    },
    unsentCopies: () => new Map(keys().filter((k) => k.startsWith(UNSENT_KEY)).map((k) => [k.slice(UNSENT_KEY.length), Number(get(k) ?? NaN)])),
    markRowsUnsent: (userId, unsent, now) => {
      readOldRowsKeys();
      markRowsUnsent(userId, unsent, now);
    },
    unsentRows: () => {
      readOldRowsKeys();
      return new Map(peopleOf(UNSENT_ROWS_KEY).map(([userId, at]) => [userId, Number(at ?? NaN)]));
    },
    markDiscard: (userId, discard) => set(DISCARD_KEY + encodeURIComponent(userId), discard ? "1" : null),
    discards: () => peopleOf(DISCARD_KEY).map(([userId]) => userId),
    // A workspace an invite just joined opens first, once; then the one this user opened last.
    lastWorkspace: (userId) => get(WORKSPACE_KEY) ?? get(workspaceKey(userId)),
    rememberWorkspace: (userId, id) => {
      if (userId === null) return set(WORKSPACE_KEY, id);
      set(workspaceKey(userId), id);
      // An invite's choice is used once, by the first person to open the app after it.
      set(WORKSPACE_KEY, null);
    },
    remember: (snapshot) => {
      set(OLD_SNAPSHOT_KEY, null);
      set(SNAPSHOT_KEY, JSON.stringify({ user: { id: snapshot.user.id, name: snapshot.user.name }, ...(snapshot.features === undefined ? {} : { features: snapshot.features }) }));
    },
    recall: () => readSnapshot(get(SNAPSHOT_KEY)),
    forget: () => {
      set(OLD_SNAPSHOT_KEY, null);
      set(SNAPSHOT_KEY, null);
    },
  };
}

const safeStorage = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

export const indexedDbServices: LocalServices = { open: openIndexedDb, purge: (match) => purgeLocal(match), ...storageSnapshots(safeStorage()) };

/** Deletes the copies `match` names, with their unsent marks, and returns their names. */
export async function purgeCopies(local: LocalServices, match: (name: string) => boolean): Promise<string[]> {
  const gone = await local.purge(match);
  for (const name of gone) local.markUnsent(name, false);
  return gone;
}

/**
 * On sign-in (M2 PR 13d): every other person's page copy is deleted, M1's included, except one holding edits the
 * server hasn't saved, which waits SPARE_UNSENT_DAYS for its owner to sign in again and send them. A mark that old,
 * or unreadable, is dropped and spares nothing. Returns the deleted copies' names.
 */
export async function sweepOthers(local: LocalServices, userId: string, now = Date.now()): Promise<string[]> {
  const oldest = now - SPARE_UNSENT_DAYS * DAY_MS;
  const spared = new Set<string>();
  for (const [name, at] of local.unsentCopies()) {
    if (at >= oldest) spared.add(name);
    else local.markUnsent(name, false);
  }
  const mine = ofUser(userId);
  return purgeCopies(local, (name) => !mine(name) && !spared.has(name));
}

/**
 * Whose rows databases stay whoever signs in or out (decision 0121): those last seen with changes to upload in the
 * past SPARE_UNSENT_DAYS, which wait for their owner to sign in again and send them. The server refuses changes older
 * than that. A note is up to a day behind the last change, so it counts for a day longer. An older or unreadable one is
 * dropped, except `keep`'s, whose rows stay anyway; one from the future, by a clock since put right, starts from now.
 */
export function sparedRows(local: Pick<LocalServices, "unsentRows" | "markRowsUnsent">, keep: string | null, now = Date.now()): Set<string> {
  const oldest = now - (SPARE_UNSENT_DAYS + 1) * DAY_MS;
  const spared = new Set<string>();
  for (const [userId, at] of local.unsentRows()) {
    if (at > now) local.markRowsUnsent(userId, true, now);
    if (at >= oldest) spared.add(userId);
    else if (userId !== keep) local.markRowsUnsent(userId, false);
  }
  return spared;
}

/**
 * Clears the device of everyone whose chosen sign-out or deletion was cut short, before anything of theirs opens, and
 * returns them. `removeRows` deletes a person's rows. Tried once: the note goes whatever happens, or it could delete
 * what they do after signing in again.
 */
export async function finishDiscards(local: LocalServices, removeRows: (userId: string) => Promise<void>): Promise<string[]> {
  const people = local.discards();
  for (const userId of people) {
    local.markRowsUnsent(userId, false);
    await Promise.allSettled([removeRows(userId), purgeCopies(local, ofUser(userId))]);
    local.markDiscard(userId, false);
  }
  return people;
}

/** Whether the body passes our validation; a local copy that doesn't is never mounted. */
export function isValidBody(doc: Y.Doc): boolean {
  try {
    yDocToDoc(doc);
    return true;
  } catch {
    return false;
  }
}

export const hasContent = (doc: Y.Doc): boolean => doc.getXmlFragment(BODY).length > 0;

/**
 * The first paint: the body drawn as static HTML through ProseMirror's serializer, from a document that passed
 * validation, while the editor mounts. No HTML string is ever parsed. Returns false if the body isn't valid.
 */
export function paintPreview(target: HTMLElement, doc: Y.Doc): boolean {
  let node;
  try {
    node = yDocToDoc(doc);
  } catch {
    return false;
  }
  target.replaceChildren(DOMSerializer.fromSchema(schema).serializeFragment(node.content, { document: target.ownerDocument }));
  return true;
}

/**
 * The page's text as this device has it, for recovery when the server refuses it (step 8b): blocks separated by blank
 * lines. A body that fails validation is read as raw text, so nothing typed is lost.
 */
export function recoverText(doc: Y.Doc): string {
  try {
    const node = yDocToDoc(doc);
    return node.textBetween(0, node.content.size, "\n\n", (leaf) => (leaf.type.name === "hardBreak" ? "\n" : ""));
  } catch {
    return doc
      .getXmlFragment(BODY)
      .toString()
      .replace(/<[^>]*>/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
}
