import type { PageStatus } from "@workspace/sync/client";
import type * as Y from "yjs";
import type { Api, Me, Page } from "./api.ts";
import type { Connect, PageConnection } from "./connection.ts";

/** A page connection a test drives by hand: set its status and saved flag, and listeners hear about it. */
export class FakeConnection implements PageConnection {
  status: PageStatus = "connecting";
  saved = false;
  closed = false;
  readonly listeners = new Set<() => void>();
  readonly pageId: string;
  readonly doc: Y.Doc;
  constructor(pageId: string, doc: Y.Doc) {
    this.pageId = pageId;
    this.doc = doc;
  }
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  set(status: PageStatus, saved = false): void {
    this.status = status;
    this.saved = saved;
    for (const l of [...this.listeners]) l();
  }
  close(): void {
    this.closed = true;
    this.set("closed");
  }
}

/** A connector that records every connection it makes. */
export function fakeConnector(): { connect: Connect; made: FakeConnection[] } {
  const made: FakeConnection[] = [];
  return {
    made,
    connect: (pageId, doc) => {
      const c = new FakeConnection(pageId, doc);
      made.push(c);
      return c;
    },
  };
}

let n = 0;
export const page = (over: Partial<Page> = {}): Page => ({ id: `p_${++n}`, parentId: null, title: `Page ${n}`, icon: null, sortKey: `a${String(n).padStart(4, "0")}`, trashedAt: null, ...over });
export const ME: Me = { user: { id: "u_1", name: "Ada" }, workspace: { id: "w_1", name: "Studio" } };

/** An in-memory apps/server with the same rules the real one keeps for M1's page list. */
export function fakeApi(start: Page[] = [], me: Me | null = ME): Api & { pages: Page[]; calls: string[] } {
  const pages = [...start];
  const calls: string[] = [];
  const unauthorized = async () => {
    const { ApiError } = await import("./api.ts");
    throw new ApiError(401, "sign in first");
  };
  const api = {
    pages,
    calls,
    me: async () => (me === null ? unauthorized() : me),
    acceptInvite: async () => ME,
    syncToken: async () => "token",
    members: async () => [{ id: "u_1", name: "Ada" }],
    signOut: async () => {
      calls.push("signOut");
      return { signedOut: true as const };
    },
    listPages: async (trashed = false) => pages.filter((p) => (p.trashedAt !== null) === trashed),
    createPage: async (body: { parentId?: string | null } = {}) => {
      calls.push(`create ${body.parentId ?? "top"}`);
      const created = page({ parentId: body.parentId ?? null, title: "" });
      pages.push(created);
      return created;
    },
    updatePage: async (id: string, change: { title?: string }) => {
      calls.push(`update ${id} ${change.title}`);
      const found = pages.find((p) => p.id === id)!;
      Object.assign(found, change);
      return found;
    },
    trashPage: async (id: string) => {
      calls.push(`trash ${id}`);
      pages.find((p) => p.id === id)!.trashedAt = "2026-11-26T00:00:00Z";
      return [id];
    },
    restorePage: async (id: string) => {
      calls.push(`restore ${id}`);
      pages.find((p) => p.id === id)!.trashedAt = null;
      return [id];
    },
  };
  return api as unknown as Api & { pages: Page[]; calls: string[] };
}
