import { BODY, schema, yDocToDoc } from "@workspace/editor";
import { DOMSerializer } from "prosemirror-model";
import { IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";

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
/** Who was signed in and their page list, so the workspace can open offline. One per browser profile. */
export type Snapshot = { me: { user: { id: string; name: string }; workspace: { id: string; name: string } }; pages: Array<{ id: string; parentId: string | null; title: string; icon: string | null; sortKey: string; trashedAt: string | null }> };
export type LocalServices = {
  open: OpenLocal;
  purge: (match: (name: string) => boolean) => Promise<string[]>;
  remember: (snapshot: Snapshot) => void;
  recall: () => Snapshot | null;
  forget: () => void;
  /** The workspace this device opened last, so the next visit opens it again (switching arrives in M2 PR 10c). */
  lastWorkspace: () => string | null;
  rememberWorkspace: (id: string) => void;
};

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
export const notSchema = (fingerprint: string) => (name: string) => name.slice(LOCAL_PREFIX.length).split(":")[1] !== fingerprint;

export const SNAPSHOT_KEY = `${LOCAL_PREFIX}snapshot`;
export const WORKSPACE_KEY = `${LOCAL_PREFIX}workspace`;

/** The snapshot kept in localStorage. Storage may be missing or full; then the workspace just needs the network. */
export function storageSnapshots(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined,
): Pick<LocalServices, "remember" | "recall" | "forget" | "lastWorkspace" | "rememberWorkspace"> {
  return {
    lastWorkspace: () => {
      try {
        return storage?.getItem(WORKSPACE_KEY) ?? null;
      } catch {
        return null;
      }
    },
    rememberWorkspace: (id) => {
      try {
        storage?.setItem(WORKSPACE_KEY, id);
      } catch {
        // The first workspace opens next time instead.
      }
    },
    remember: (snapshot) => {
      try {
        storage?.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
      } catch {
        // Full or blocked storage: opening offline won't work, nothing else changes.
      }
    },
    recall: () => {
      try {
        const raw = storage?.getItem(SNAPSHOT_KEY);
        if (raw === null || raw === undefined) return null;
        const value = JSON.parse(raw) as Snapshot;
        return typeof value?.me?.user?.id === "string" && Array.isArray(value.pages) ? value : null;
      } catch {
        return null;
      }
    },
    forget: () => {
      try {
        storage?.removeItem(SNAPSHOT_KEY);
      } catch {
        // Nothing to remove.
      }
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
