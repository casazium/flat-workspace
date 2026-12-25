import type { PageStatus } from "@workspace/sync/client";
import * as Y from "yjs";
import { ApiError, type Account, type Activity, type ActivityWho, type AiStatus, type Api, type Me, type NewToken, type Page, type PlanView, type SearchAnswer, type TemplateCopyRequest, type Tokens } from "./api.ts";
import type { Connect, PageConnection } from "./connection.ts";
import { fakeOpenRows, mirror, sqliteRows } from "../rows/testing.ts";

/** A server that takes no payments, as the plan screen reads it (M7 PR 2). */
export const BILLING_OFF: PlanView["billing"] = { enabled: false, canManage: false, status: null, periodEnd: null, cancelAtPeriodEnd: false, hasCustomer: false, live: false, offers: [], ai: null };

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

/** Adds a paragraph holding `text` to `doc`'s body as the document's own change, as typing in the editor does. */
export function typeInto(doc: Y.Doc, text: string, id = "b_typed"): void {
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.setAttribute("id", id);
  const run = new Y.XmlText();
  run.insert(0, text);
  paragraph.insert(0, [run]);
  doc.getXmlFragment("body").push([paragraph]);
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
 * An in-memory apps/server. `account` null means signed out; `signIn` signs in as ACCOUNT. Sync token requests made
 * without a workspace chosen are refused, as the server refuses them. `pages` are the server's pages: synced rows
 * opened in `fakeWorld` start with them. Pages are written on the device since M2 PR 10b, so there are no page routes.
 */
export type FakeApi = Api & {
  pages: Page[];
  calls: string[];
  account: () => Promise<Account>;
  signedIn: () => Account | null;
  /** Whose pages the app said it opens, with the workspace (decision 0121). */
  person: () => string | null;
  /** How the fake server answers searches; nothing found until a test says otherwise. */
  searching: (query: string, signal?: AbortSignal) => Promise<SearchAnswer>;
  /** How the fake server answers link cards' titles; none until a test says otherwise. */
  previewing: (url: string) => Promise<string | null>;
  /** How the fake server answers a template's copy: a page id from the request's, until a test says otherwise. */
  copying: (request: TemplateCopyRequest) => Promise<string>;
};
export function fakeApi(start: Page[] = [], account: Account | null = ACCOUNT): FakeApi {
  const pages = [...start];
  const calls: string[] = [];
  let current = account;
  let workspace: string | null = null;
  let person: string | null = null;
  const refuse = (status: number, message: string) => Promise.reject(new ApiError(status, message));
  const scoped = <T>(work: () => T): Promise<T> => {
    if (current === null) return refuse(401, "sign in first");
    if (workspace === null) return refuse(401, "sign in first");
    if (!current.workspaces.some((w) => w.id === workspace)) return refuse(404, "no such workspace");
    return Promise.resolve(work());
  };
  const api = {
    pages,
    calls,
    signedIn: () => current,
    person: () => person,
    useWorkspace: (id: string | null, userId: string | null = null) => {
      workspace = id;
      person = userId;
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
      return "done" as const;
    },
    // No sign-out waits for the server unless a test says so (M7 PR 6d).
    signOutPending: () => false,
    finishSignOut: async () => true,
    onSignOutSent: () => () => {},
    startInvite: async () => ({ workspace: { id: "w_1", name: "Studio" }, role: "member" as const }),
    pendingInvite: async () => ({ workspace: { id: "w_1", name: "Studio" }, role: "member" as const }),
    signInMethods: async () => ({ code: true, google: false }),
    googleUrl: async (next: string) => {
      calls.push(`google ${next}`);
      return `https://accounts.google.com/o/oauth2/v2/auth?next=${next}`;
    },
    redeemInvite: async () => ({ workspace: { id: "w_1", name: "Studio" }, role: "member" as const }),
    makeWorkspace: async ({ id, name, displayName }: { id: string; name: string; displayName?: string }) => {
      if (current === null) return refuse(401, "sign in first");
      calls.push(`make workspace ${name}${displayName === undefined ? "" : ` as ${displayName}`}`);
      current = { ...current, user: { ...current.user, name: displayName ?? current.user.name }, workspaces: [...current.workspaces, { id, name, role: "owner" }] };
      return { workspace: { id, name }, role: "owner" as const };
    },
    acceptTerms: async (version: string) => {
      calls.push(`accept terms ${version}`);
      if (current !== null) current = { ...current, termsAccepted: true };
      return { accepted: version };
    },
    syncToken: () => scoped(() => "token"),
    createInvite: (role: string) =>
      scoped(() => {
        calls.push(`invite ${workspace} ${role}`);
        return { invite: { id: `i_${calls.length}`, role, expiresAt: "2026-12-15T00:00:00.000Z" }, link: `http://localhost:4320/invite#secret-${calls.length}` };
      }),
    slack: () => scoped(() => ({ available: false, connection: null })),
    connectSlack: () => scoped(() => "https://slack.com/oauth/v2/authorize?state=s"),
    disconnectSlack: () => scoped(() => void calls.push(`disconnect slack ${workspace}`)),
    searching: async (_query: string, _signal?: AbortSignal): Promise<SearchAnswer> => ({ results: [], preparing: false }),
    search(query: string, signal?: AbortSignal) {
      return scoped(() => {
        calls.push(`search ${query}`);
        return this.searching(query, signal);
      }).then((answer) => answer);
    },
    previewing: async (_url: string): Promise<string | null> => null,
    linkPreview(pageId: string, url: string) {
      // Like the server, which reads the session for the workspace in use.
      return scoped(() => {
        calls.push(`link preview ${pageId} ${url}`);
        return this.previewing(url);
      }).then((title) => title);
    },
    copying: async (request: TemplateCopyRequest): Promise<string> => `p_copy_${request.requestId}`,
    copyTemplate(request: TemplateCopyRequest) {
      return scoped(() => {
        calls.push(`copy ${request.template} ${request.destination}${request.parentId === undefined ? "" : ` ${request.parentId}`} ${request.today} ${request.requestId}`);
        return this.copying(request);
      }).then((id) => id);
    },
    // AI is off in the fake server until a test says otherwise (M6 PR 1).
    aiStatus: () => scoped((): AiStatus => ({ available: false, reason: "off", where: null, privateAsked: false, privateAllowed: false, mcpEnabled: false })),
    setAiPrivate: (allowed: boolean) => scoped(() => void calls.push(`ai private ${allowed}`)),
    // Comped Team, with no member cap, until a test says otherwise (M7 PR 1).
    plan: () =>
      scoped(
        (): PlanView => ({
          plan: "team",
          name: "Team",
          source: "comped",
          compedUntil: "2028-01-01T00:00:00.000Z",
          limits: { memberCap: null, fairUseMembers: 100, storageBytes: 250 * 1024 ** 3, historyDays: 365, managedAi: true },
          usage: { members: 1, guests: 0, storageBytes: 0, removedBytes: 0 },
          seatsLeft: null,
          historyKeptDays: 365,
          over: [],
          billing: BILLING_OFF,
        }),
      ),
    // Deleting (M7 PR 4): the workspace in use, and the account, which signs it out on the server.
    deleteWorkspace: (name: string) => scoped(() => void calls.push(`delete workspace ${name}`)),
    // Where the account is signed in (M7 PR 6b): this browser only, until a test says otherwise.
    sessions: async () => (current === null ? refuse(401, "sign in first") : [{ id: "s_this", startedAt: "2026-12-17T09:00:00.000Z", endsAt: "2026-12-24T09:00:00.000Z", browser: "Firefox on macOS", current: true }]),
    endSession: async (id: string) => void calls.push(`end session ${id}`),
    endOtherSessions: async () => (calls.push("end other sessions"), 0),
    accountDeletion: async () => (current === null ? refuse(401, "sign in first") : { blockers: [], deletes: [], signInNeeded: false }),
    deleteAccount: async () => {
      if (current === null) return refuse(401, "sign in first");
      calls.push("delete account");
      current = null;
    },
    // No tokens, and MCP off, until a test says otherwise (M6 PR 3a).
    tokens: () => scoped((): Tokens => ({ mcpEnabled: false, mine: [], everyone: null })),
    makeToken: (input: NewToken) => scoped(() => void calls.push(`make token ${input.name}`)).then(() => refuse(403, "this workspace doesn't let members connect their own AI tools")),
    revokeToken: (id: string) => scoped(() => void calls.push(`revoke token ${id}`)),
    // Nothing done by an agent, until a test says otherwise (M6 PR 4b).
    activity: (who: ActivityWho, cursor: string | null) => scoped((): Activity => (calls.push(`activity ${who} ${cursor ?? "first"}`), { actions: [], next: null })),
    // An OAuth request the fake server can't vouch for (M6 PR 4a).
    oauthCheck: async () => ({ state: "untrusted", message: "This app isn't one we can send you back to." }),
    oauthApprove: () => refuse(400, "that request isn't valid"),
    oauthDeny: () => refuse(400, "that request isn't valid"),
    askInline: () => refuse(503, "AI isn't available here"),
    askChat: () => refuse(503, "AI isn't available here"),
    applyChat: () => refuse(503, "AI isn't available here"),
    powersyncToken: async () => (current === null ? refuse(401, "sign in first") : { token: "ps-token", expiresAt: "2026-12-09T00:00:00Z" }),
  };
  return api as unknown as FakeApi;
}

/**
 * apps/server and PowerSync together: the fake API, and synced rows that open with its pages (in the account's first
 * workspace). Writes made in the app go to those rows and their stand-in queue. `synced: false` opens rows that
 * haven't finished a first sync. A guest's pages are view only except those in `edit` (M2 PR 11d).
 */
export function fakeWorld(pages: Page[] = [], account: Account | null = ACCOUNT, { synced = true, edit = new Set() }: { synced?: boolean; edit?: ReadonlySet<string> } = {}) {
  const api = fakeApi(pages, account);
  const rows = fakeOpenRows(() => {
    const who = api.signedIn() ?? account;
    const made = sqliteRows({ synced, ...(who === null ? {} : { userId: who.user.id }) });
    if (who !== null) mirror(made, who, api.pages, undefined, edit);
    return made;
  });
  return { api, rows };
}
