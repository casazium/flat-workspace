import * as Y from "yjs";
import { storageSnapshots, type LocalServices, type OpenLocal } from "./local.ts";

/** An in-memory stand-in for IndexedDB copies: what a test stores, a page loads; edits are kept as they happen. */
export function memoryLocal(): LocalServices & { stored: Map<string, Uint8Array>; log: string[]; open: OpenLocal } {
  const stored = new Map<string, Uint8Array>();
  const log: string[] = [];
  const open: OpenLocal = async (name, doc) => {
    const saved = stored.get(name);
    if (saved !== undefined) Y.applyUpdate(doc, saved, "local");
    const keep = () => stored.set(name, Y.encodeStateAsUpdate(doc));
    doc.on("update", keep);
    log.push(`open ${name}`);
    return {
      clear: async () => {
        doc.off("update", keep);
        stored.delete(name);
        log.push(`clear ${name}`);
      },
      destroy: async () => {
        doc.off("update", keep);
        log.push(`destroy ${name}`);
      },
    };
  };
  const memory = new Map<string, string>();
  const snapshots = storageSnapshots({
    getItem: (k) => memory.get(k) ?? null,
    setItem: (k, v) => void memory.set(k, v),
    removeItem: (k) => void memory.delete(k),
    key: (i) => [...memory.keys()][i] ?? null,
    get length() {
      return memory.size;
    },
  });
  return {
    ...snapshots,
    stored,
    log,
    open,
    purge: async (match) => {
      const gone = [...stored.keys()].filter((n) => match(n));
      for (const n of gone) stored.delete(n);
      log.push(`purge ${gone.length}`);
      return gone;
    },
  };
}
