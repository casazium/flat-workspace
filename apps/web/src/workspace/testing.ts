import type { PageStatus } from "@workspace/sync/client";
import type * as Y from "yjs";
import { ApiError, type Account, type Api, type Me, type Page } from "./api.ts";
import type { Connect, PageConnection } from "./connection.ts";
import { fakeOpenRows, mirror, sqliteRows } from "../rows/testing.ts";

/** A page connection a test drives by hand: set its status and saved flag, and listeners hear about it. */
export class FakeConnection implements PageConnection {
  status: PageStatus = "connecting";
  saved = false;
  readOnly = false;
  unsent = false;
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
export const ACCOUNT: Account = { user: { id: "u_1", email: "ada@example.test", name: "Ada" }, workspaces: [{ id: "w_1", name: "Studio", role: "member" }] };

/**
 * An in-memory apps/server with the same rules the real one keeps for the page list. `account` null means signed out;
 * `signIn` signs in as ACCOUNT. Page requests made without a workspace chosen are refused, as the server refuses them.
 */
export type FakeApi = Api & { pages: Page[]; calls: string[]; account: () => Promise<Account>; signedIn: () => Account | null; onWrite: () => void };
export function fakeApi(start: Page[] = [], account: Account | null = ACCOUNT): FakeApi {
  const pages = [...start];
  const calls: string[] = [];
  let current = account;
  let workspace: string | null = null;
  const refuse = (status: number, message: string) => Promise.reject(new ApiError(status, message));
  const scoped = <T>(work: () => T): Promise<T> => {
    if (current === null) return refuse(401, "sign in first");
    if (workspace === null) return refuse(401, "sign in first");
    if (!current.workspaces.some((w) => w.id === workspace)) return refuse(404, "no such workspace");
    return Promise.resolve(work());
  };
  const wrote = <T>(value: T): T => {
    api.onWrite();
    return value;
  };
  const api = {
    pages,
    calls,
    signedIn: () => current,
    // Called after each change to the pages, so the test's synced rows can follow, as PowerSync would.
    onWrite: () => {},
    useWorkspace: (id: string | null) => {
      workspace = id;
    },
    workspace: () => workspace,
    account: async () => (current === null ? refuse(401, "sign in first") : current),
    requestCode: async (email: string) => void calls.push(`code ${email}`),
    signIn: async (email: string, code: string) => {
      calls.push(`sign in ${email} ${code}`);
      current = ACCOUNT;
    },
    signOut: async () => {
      calls.push("signOut");
      current = null;
    },
    startInvite: async () => ({ workspace: { id: "w_1", name: "Studio" }, role: "member" as const }),
    pendingInvite: async () => ({ workspace: { id: "w_1", name: "Studio" }, role: "member" as const }),
    signInMethods: async () => ({ code: true, google: false }),
    googleUrl: async (next: string) => {
      calls.push(`google ${next}`);
      return `https://accounts.google.com/o/oauth2/v2/auth?next=${next}`;
    },
    redeemInvite: async () => ({ workspace: { id: "w_1", name: "Studio" }, role: "member" as const }),
    syncToken: () => scoped(() => "token"),
    powersyncToken: async () => (current === null ? refuse(401, "sign in first") : { token: "ps-token", expiresAt: "2026-12-09T00:00:00Z" }),
    members: () => scoped(() => [{ id: "u_1", name: "Ada" }]),
    listPages: (trashed = false) => scoped(() => pages.filter((p) => (p.trashedAt !== null) === trashed)),
    createPage: (body: { parentId?: string | null } = {}) =>
      scoped(() => {
        calls.push(`create ${body.parentId ?? "top"}`);
        const created = page({ parentId: body.parentId ?? null, title: "" });
        pages.push(created);
        return wrote(created);
      }),
    updatePage: (id: string, change: { title?: string }) =>
      scoped(() => {
        calls.push(`update ${id} ${change.title}`);
        const found = pages.find((p) => p.id === id)!;
        Object.assign(found, change);
        return wrote(found);
      }),
    trashPage: (id: string) =>
      scoped(() => {
        calls.push(`trash ${id}`);
        pages.find((p) => p.id === id)!.trashedAt = "2026-11-26T00:00:00Z";
        return wrote([id]);
      }),
    restorePage: (id: string) =>
      scoped(() => {
        calls.push(`restore ${id}`);
        pages.find((p) => p.id === id)!.trashedAt = null;
        return wrote([id]);
      }),
  };
  return api as unknown as FakeApi;
}

/**
 * apps/server and PowerSync together: the fake API, and synced rows that follow its pages (in the account's first
 * workspace) after every write. `synced: false` opens rows that haven't finished a first sync.
 */
export function fakeWorld(pages: Page[] = [], account: Account | null = ACCOUNT, { synced = true }: { synced?: boolean } = {}) {
  const api = fakeApi(pages, account);
  const rows = fakeOpenRows(() => {
    const made = sqliteRows({ synced });
    const who = api.signedIn() ?? account;
    if (who !== null) mirror(made, who, api.pages);
    return made;
  });
  api.onWrite = () => {
    const who = api.signedIn();
    const last = rows.made.at(-1)?.rows;
    if (who !== null && last !== undefined) mirror(last, who, api.pages);
  };
  return { api, rows };
}
