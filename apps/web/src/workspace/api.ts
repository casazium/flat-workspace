import type { EarlierProposal } from "@workspace/ai/earlier";
import { ownLocale } from "@workspace/schema/numbers";
import { localDay } from "./day.ts";
import { mayBeFor } from "../rows/token.ts";
import { CHANGES_BY } from "../rows/upload.ts";

/**
 * The web app's client for apps/server (M1 plan, PR 4; accounts in M2 PR 5b). Same-origin requests with the session
 * cookie; errors become an ApiError carrying the status, so the app can tell "sign in first" (401) from the rest.
 *
 * Accounts sign in with an emailed code. Sync token requests name one workspace in the `x-workspace-id` header:
 * `useWorkspace` sets it once the app has chosen which workspace to open. Pages are read and written through PowerSync
 * (M2 PR 10a and 10b); M1's page and member routes are gone from apps/server (PR 13a).
 */
export type Role = "owner" | "admin" | "member" | "guest";
export type Me = { user: { id: string; name: string }; workspace: { id: string; name: string } };
export type Account = { user: { id: string; email: string; name: string | null }; workspaces: Array<{ id: string; name: string; role: Role }>; /** What this server can do that an earlier one couldn't (M1b PR 1); absent on an earlier one. */ features?: readonly string[]; /** Whether the beta terms in force are accepted (decision 0107); absent on an earlier server. */ termsAccepted?: boolean; /** Only for whoever runs the server (decision 0139); null when it couldn't be read just now. */ mail?: MailStatus | null };
/** How the server's email is going: how much of its provider's limit is used, and the last sign-in code it couldn't send. */
export type MailStatus = {
  used: { sent: number; limit: number; per: "month" | "day"; since: string; fixed: boolean; level: "near" | "held" | "reached" | null; holding: boolean } | null;
  refused: { at: string; why: string; since: boolean } | null;
};
export type Joined = { workspace: { id: string; name: string }; role: Role };
/** One place the account is signed in (M7 PR 6b): when it began and ends, the browser in a few words, and whether it's this one. */
export type SignedInSession = { id: string; startedAt: string; endsAt: string; browser: string; current: boolean };
/** What deleting the account would do (M7 PR 4): workspaces that block it, and those deleted with it. */
export type AccountDeletion = { blockers: Array<{ id: string; name: string }>; deletes: Array<{ id: string; name: string }>; signInNeeded: boolean };
/** `kind`: a database, or a row of one (M3 PR 3); absent for a plain page. */
export type Page = { id: string; parentId: string | null; title: string; icon: string | null; sortKey: string; trashedAt: string | null; kind?: "database" | "row" };
/** An invite link just made, and when it stops working. */
export type Invite = { invite: { id: string; role: Role; expiresAt: string }; link: string };
/** How this server lets people sign in. */
export type SignInMethods = { code: boolean; google: boolean };
/** Where Google sends the person back to: the workspace, or the invite they were joining (M2 PR 7). */
export type GoogleNext = "workspace" | "invite" | "oauth";

/**
 * Why a version was kept: while people were editing, just before something replaced the page (M5 PR 4), or just after
 * an agent changed it (M6 PR 2b).
 */
export type VersionKind = "edits" | "restore" | "import" | "repair" | "agent";
/**
 * A version of a page: who edited since the one before, without names this person may not know. An agent's says how
 * the agent was reached, and through which API token.
 */
export type PageVersion = {
  id: string;
  takenAt: string;
  kind: VersionKind;
  title: string | null;
  /** `deleted`: the author's account is gone (M7 PR 4). */
  authors: Array<{ id: string | null; name: string | null; deleted?: true }>;
  agent?: { via: "chat" | "mcp"; name: string | null };
};
export type VersionBody = PageVersion & { doc: object };

/** A workspace's Slack connection (M5 PR 5). `broken`: Slack stopped taking it, so someone must connect again. */
export type SlackStatus = { available: boolean; connection: { team: string; connectedAt: string; connectedBy: string | null; broken: boolean } | null };

/** A piece of a search result's text: plain, matched, or a mention for the device to name (M1b PR 2). */
export type SearchSegment = { text: string; mark?: true } | { mention: { kind: string; id: string } };
/** A page the server found by its words; `blockId` is where to open it, null for a match in its title or a cell. */
export type SearchResult = { pageId: string; title: string; kind: "page" | "database" | "row"; blockId: string | null; snippet: SearchSegment[] };
/** `preparing`: some pages the person can read are still waiting to be read for search, after an update. */
export type SearchAnswer = { results: SearchResult[]; preparing: boolean };

/** Why AI can't answer here (M6 PR 1): a guest, switched off, not set up on this server, or a key that stopped working. */
export type AiUnavailable = "guest" | "off" | "plan" | "not-set-up" | "key-broken";
/** What a member is told about AI: whether it answers, where requests go, and their Private pages' choice. */
export type AiStatus = {
  available: boolean;
  reason: AiUnavailable | null;
  where: string | null;
  privateAsked: boolean;
  privateAllowed: boolean;
  /** Whether MCP is on in the workspace, so the person can make tokens (M6 PR 3a). */
  mcpEnabled: boolean;
};
/** API tokens (M6 PR 3a, decision 0083): what a token may do, and how one is seen; never the token but once. */
export type TokenLevel = "read" | "write" | "trash";
export type TokenView = {
  id: string;
  name: string;
  level: TokenLevel;
  /** The token's first characters; null for a connected app, which has no token of its own (M6 PR 4a). */
  prefix: string | null;
  /** For a connected app: where its details came from. */
  app?: { kind: "metadata"; host: string } | { kind: "registered" } | null;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  expired: boolean;
  person: { id: string; name: string | null };
};
export type Tokens = { mcpEnabled: boolean; mine: TokenView[]; everyone: TokenView[] | null };
/** What an agent did, other than page text (M6 PR 4b; docs/design/m6-ai-mcp.md, "Agent edits"). */
export type ActivityAction = {
  id: string;
  at: string;
  via: "chat" | "mcp";
  tokenName: string | null;
  action: "create_page" | "create_database" | "rename_page" | "move_page" | "trash_page" | "create_row" | "update_row" | "trash_row";
  person: { id: string; name: string | null } | null;
  /** Null when the person looking can't see it, or it was deleted for good: `pageMissing` says which. */
  page: { id: string; title: string; trashed: boolean } | null;
  pageMissing: "deleted" | "hidden" | null;
};
export type ActivityWho = "mine" | "everyone";
export type Activity = { actions: ActivityAction[]; next: string | null };
/** What the OAuth consent screen is told about a request (M6 PR 4a; decision 0085). */
export type OAuthCheck =
  | { state: "untrusted"; message: string }
  | { state: "back"; message: string; back: string }
  | {
      state: "ok";
      /** `refreshes`: false for an app that can't renew its access, which stays connected for an hour (M7 PR 6f). */
      app: { name: string; from: { kind: "metadata"; host: string } | { kind: "registered" }; verified: boolean; refreshes: boolean };
      redirect: { host: string; loopback: boolean };
      maxLevel: TokenLevel;
      account: { email: string; workspaces: Array<{ id: string; name: string; mcpEnabled: boolean; full: boolean }> } | null;
    };
export type NewToken = { name: string; level: TokenLevel; expiresInDays: number | null };
export type MadeToken = { token: string; view: TokenView };
export type AiMode = "managed" | "anthropic-key" | "openai-key" | "endpoint";
export type AiMonth = {
  month: string;
  spentMicros: number;
  reservedMicros: number;
  requests: number;
  byPerson: Array<{ userId: string | null; name: string | null; spentMicros: number; requests: number }>;
  byFeature: Array<{ feature: string; spentMicros: number; requests: number }>;
};
/** A workspace's AI settings, for its owners and admins. Amounts are millionths of a dollar. */
export type AiSettings = {
  aiEnabled: boolean;
  mcpEnabled: boolean;
  mode: AiMode;
  model: string;
  keyHint: string | null;
  endpointUrl: string | null;
  keyBroken: boolean;
  monthlyCapMicros: number | null;
  personCapMicros: number | null;
  /** The most managed AI may cost a workspace a month on this server. */
  serverCapMicros: number;
  /** Whether the workspace pays through Stripe, and so is billed for managed AI (M7 PR 3). */
  billed: boolean;
  paymentFailing: boolean;
  paidDefaultMicros: number;
  paidMaxMicros: number;
  managedAvailable: boolean;
  /** Whether the workspace's plan includes managed AI: Free's doesn't (M7 PR 1). */
  managedOnPlan: boolean;
  ownKeysAvailable: boolean;
  claudeModels: string[];
  month: AiMonth;
};
/** A limit a workspace has passed (M7 PR 1). */
export type PlanOver = "members" | "storage" | "ai" | "fair_use";
/** The workspace's plan, what it allows and what it uses, for owners and admins (M7 PR 1; decision 0088). */
export type PlanView = {
  plan: "free" | "starter" | "team" | "business";
  name: string;
  source: "free" | "stripe" | "comped";
  compedUntil: string | null;
  limits: { memberCap: number | null; fairUseMembers: number | null; storageBytes: number; historyDays: number; managedAi: boolean };
  /** `removedBytes`: the part of `storageBytes` only removed files hold, until they are deleted (decision 0151). */
  usage: { members: number; guests: number; storageBytes: number; removedBytes: number };
  seatsLeft: number | null;
  historyKeptDays: number;
  over: PlanOver[];
  /** Buying and managing the plan (M7 PR 2). */
  billing: PlanBilling;
};
export type PlanBilling = {
  enabled: boolean;
  canManage: boolean;
  status: string | null;
  periodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  hasCustomer: boolean;
  live: boolean;
  offers: { plan: PlanView["plan"]; name: string; monthlyCents: number }[];
  /** Managed AI's money (M7 PR 3): billed to the workspace or paid by us, this month, and not yet invoiced. */
  ai: { billed: boolean; monthMicros: number; unbilledMicros: number } | null;
};
export type AiSettingsChange = Partial<Pick<AiSettings, "aiEnabled" | "mcpEnabled" | "model" | "monthlyCapMicros" | "personCapMicros">> & { mode?: "managed" };
/** A workspace's own key or endpoint, to check or save. */
export type AiOwn = { mode: Exclude<AiMode, "managed">; key?: string; endpointUrl?: string };
export type InlineRequest = { pageId: string; action: string; selection: string; title: string; before: string; after: string; language?: string; instruction?: string };
/** A line of a streamed answer: more text, the end, or why it stopped. */
export type InlineLine =
  | { type: "text"; text: string }
  /** A fallback model took over and starts the answer again: what came so far is dropped. */
  | { type: "restart" }
  | { type: "done"; stop: "end" | "limit" | "refusal" }
  | { type: "error"; code: string; message: string; retryAfterS?: number };

/** One message of a chat, as the server takes the conversation back: its words, and what an answer proposed (decision 0138). */
export type ChatMessage = { role: "user" | "assistant"; text: string; proposals?: EarlierProposal[] };
export type ChatRequest = { chatId: string; pageId: string | null; messages: ChatMessage[]; /** Whether a change proposed earlier in the chat was applied, or still can be: sent beside the body, which an earlier server is strict about. */ stands?: boolean };
/** A change chat proposes: the input Apply takes, and what it would do. */
export type ChatProposal = { id: string; tool: "edit_page" | "create_page" | "create_database" | "rename_page" | "create_row" | "update_row"; input: Record<string, unknown>; preview: ProposalPreview };
export type ProposalPreview =
  /** `private` is whether the page is the person's own Private page; a server older than this app doesn't say. */
  | { page: { id: string; title: string }; markdown: string; removed: string | null; private?: boolean }
  | { parent: { id: string; title: string } | null; private: boolean; title: string; markdown: string; /** Chat called it Private, though others will see it (decision 0174). */ saidPrivate?: boolean }
  /** A new database: its columns, its first rows and how many there are. A select's value is its option's name. */
  | { parent: { id: string; title: string } | null; private: boolean; title: string; table: ProposedTable }
  /** A new title for a page; `page.title` is the one it has. */
  | { page: { id: string; title: string }; title: string }
  | { database: { id: string; title: string }; row: { id: string; title: string } | null; title: string | null; cells: Array<{ propertyId: string; name: string; type: string; value: unknown; shown: string }> };
export type ProposedTable = {
  /** The heading of the column whose values are the rows' titles. */
  titleColumn: string;
  columns: Array<{ name: string; type: "text" | "number" | "date" | "checkbox" | "select" | "url"; format?: "plain" | "percent" }>;
  rows: Array<{ title: string; values: Array<string | number | boolean | null> }>;
  count: number;
};
export type ChatLine =
  | { type: "text"; text: string }
  /** A fallback model took over: the text since the round began is dropped. */
  /** `claim`: the answer claims a change it didn't propose. It is asked for "again", or comes "back" as that failed. */
  | { type: "restart"; claim?: "again" | "back" }
  | { type: "step"; tool: string }
  | { type: "cite"; pageId: string; title: string }
  /** `replaces` is the id of an earlier proposal in this answer that this one corrects. */
  | { type: "proposal"; proposal: ChatProposal; replaces?: string }
  /** A Private page was asked for, and this AI may not use Private: allowing it is offered. */
  | { type: "private" }
  /** The figures the model was just given, as this browser writes them. */
  | { type: "figures"; written: string[] }
  | { type: "done"; stop: string }
  | { type: "error"; code: string; message: string; retryAfterS?: number };
export type ApplyRequest = { chatId: string; tool: ChatProposal["tool"]; input: Record<string, unknown>; idempotencyKey: string };

export const WORKSPACE_HEADER = "x-workspace-id";
/**
 * What this app's chat can show, beside the cards it began with (decision 0158). The server offers a model only the
 * changes the tab can show, so one opened before a release isn't sent a card it doesn't know.
 */
export const CHAT_SHOWS = { "x-chat-shows": "database, family" } as const;
/** How this browser writes numbers, so that chat gives a total as the table would (decision 0169). */
export const NUMBERS_HEADER = "x-number-locale";
/** The day it is for this person, so that chat knows what is overdue and which week is this one (decision 0181). */
export const TODAY_HEADER = "x-today";
export const STANDS_HEADER = "x-chat-stands";
/** Digits in an emailed sign-in code (apps/server's CODE_DIGITS). */
export const CODE_DIGITS = 8;

/** What deleting pages for good takes and changes, as the server counts it. */
export type TrashEffects = { pages: number; tables: number; rows: number; files: number; breaks: string[]; moreBreaks: number };
export type PageLook = TrashEffects & { mark: string };
export type TrashLook = TrashEffects & { lines: { id: string; title: string; mark: string }[]; recent: number };

export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  /** Better Auth's error code, such as INVALID_OTP, when the answer carries one. */
  readonly code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const historyPath = (pageId: string) => `/api/pages/${encodeURIComponent(pageId)}/history`;

/**
 * Where a sign-out the server hasn't heard of yet is noted (M7 PR 6d; decision 0098): the time, and nothing about who.
 * Kept with the device's other notes (offline/local.ts's prefix), and separately from what a sign-out clears.
 */
export const SIGN_OUT_PENDING_KEY = "fw1:signout-pending";
const SIGN_OUT_PATH = "/api/auth/sign-out";
/** What a refused request says while a sign-out is waiting for the server: the person signed out on this device. */
export const SIGN_OUT_PENDING_CODE = "SIGN_OUT_PENDING";
/** Statuses that mean the server couldn't be reached: nothing answered, or the proxy in front of it did. */
export const unreachable = (error: unknown): boolean => error instanceof ApiError && [0, 502, 503, 504].includes(error.status);

/** What a refusal says when the server is away: the proxy in front answers and gives no reason, or the server is closing. */
export const SERVER_AWAY = "the server can't be reached right now";
/** Why a request was refused. Our routes answer { error }; Better Auth's answer { message }. */
function reasonOf(status: number, data: { error?: unknown; message?: unknown } | null): string {
  const away = [502, 503, 504].includes(status);
  const said = typeof data?.error === "string" ? data.error : typeof data?.message === "string" ? data.message : null;
  // A server that is closing says only this, which is no reason of ours.
  return said !== null && !(away && said === "Service Unavailable") ? said : away ? SERVER_AWAY : `request failed (${status})`;
}

/** How a sign-out went: done on the server, or done on this device with the server still to be told. */
export type SignedOut = "done" | "pending";

/** How much later than a pending sign-out a session must begin to be taken as a newer sign-in it mustn't end. */
export const NEWER_SESSION_MARGIN_MS = 60_000;

// The app's API client registers its pending sign-out here, so requests made outside it wait on the same one.
let sessionGate: () => Promise<boolean> = async () => true;
/**
 * `fetch` for requests made outside the API client that carry the session (row uploads, files, imports): like the
 * client, it sends a pending sign-out first, and while it can't, fails as if the server couldn't be reached, so what
 * waits to upload stays queued (M7 PR 6d).
 */
export const gatedFetch: typeof fetch = async (input, init) => {
  if (!(await sessionGate())) throw new TypeError("signed out on this device; the server hasn't been told yet");
  return fetch(input, init);
};

export type Api = ReturnType<typeof createApi>;

/** Where a template's copy goes, the day it's made on (the person's own), and the id that makes asking twice safe. */
export type TemplateCopyRequest = { requestId: string; template: string; destination: "top" | "private" | "page"; parentId?: string; today: string };

/** `storage`: where a pending sign-out is noted; without one, signing out needs the server (tests, and blocked storage). */
export function createApi(fetcher: typeof fetch = (...args) => fetch(...args), base = "", storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  let workspace: string | null = null;
  let person: string | null = null;
  const pending = (): boolean => {
    try {
      return storage?.getItem(SIGN_OUT_PENDING_KEY) != null;
    } catch {
      return false;
    }
  };
  const settle = () => {
    try {
      storage?.removeItem(SIGN_OUT_PENDING_KEY);
    } catch {
      // Blocked storage: the next request sends the sign-out again, which is harmless.
    }
  };
  /** Notes a pending sign-out, and says whether it could: a note that can't be kept can't be acted on later. */
  const note = (): boolean => {
    try {
      if (storage === undefined) return false;
      storage.setItem(SIGN_OUT_PENDING_KEY, new Date().toISOString());
      return storage.getItem(SIGN_OUT_PENDING_KEY) !== null;
    } catch {
      return false;
    }
  };
  /**
   * Asks the server to end the session, and says whether it did. Better Auth answers `{ success: true }` (with or
   * without a session); anything else, such as a captive portal's page, didn't reach it. 401 means already ended.
   */
  async function endSession(): Promise<void> {
    if (await newerSession()) return;
    let response: Response;
    try {
      response = await fetcher(`${base}${SIGN_OUT_PATH}`, { method: "POST", credentials: "same-origin", headers: {} });
    } catch {
      throw new ApiError(0, "can't reach the server");
    }
    if (response.status === 401) return;
    const data = (await response.json().catch(() => null)) as { success?: unknown; error?: unknown; message?: unknown; code?: unknown } | null;
    if (response.ok && data?.success === true) return;
    if (response.ok) throw new ApiError(0, "can't reach the server");
    const message = reasonOf(response.status, data);
    throw new ApiError(response.status, message, typeof data?.code === "string" ? data.code : null);
  }
  /**
   * Whether this browser's session began after the sign-out was noted: a sign-in finished since, in another tab or by
   * Google's return, which the note must not end. The note's time is this device's clock, so it's moved by how far that
   * is from the server's (its `Date` header), and the session must be newer by a margin: when unsure, the session ends.
   */
  async function newerSession(): Promise<boolean> {
    let noted: number;
    try {
      noted = Date.parse(storage?.getItem(SIGN_OUT_PENDING_KEY) ?? "");
    } catch {
      return false;
    }
    if (!Number.isFinite(noted)) return false;
    let response: Response;
    try {
      response = await fetcher(`${base}/api/account/sessions`, { method: "GET", credentials: "same-origin", headers: {} });
    } catch {
      throw new ApiError(0, "can't reach the server");
    }
    if (!response.ok) return false;
    const data = (await response.json().catch(() => null)) as { sessions?: Array<{ current?: unknown; startedAt?: unknown }> } | null;
    // Not the server's answer (a captive portal's page): the sign-out itself finds that out.
    if (!Array.isArray(data?.sessions)) return false;
    const current = data.sessions.find((s) => s.current === true);
    const started = typeof current?.startedAt === "string" ? Date.parse(current.startedAt) : Number.NaN;
    const serverNow = Date.parse(response.headers.get("date") ?? "");
    const skew = Number.isFinite(serverNow) ? serverNow - Date.now() : 0;
    return Number.isFinite(started) && started > noted + skew + NEWER_SESSION_MARGIN_MS;
  }
  // One at a time: every request waiting on a pending sign-out waits on the same one.
  let finishing: Promise<boolean> | null = null;
  /** Tells the server of a pending sign-out, if there is one, and says whether none is left. */
  function finishPending(): Promise<boolean> {
    if (!pending()) return Promise.resolve(true);
    finishing ??= endSession().then(
      () => {
        settle();
        for (const listener of settledListeners) listener();
        return true;
      },
      () => false,
    ).finally(() => {
      finishing = null;
    });
    return finishing;
  }
  if (storage !== undefined) sessionGate = finishPending;
  // Told when a pending sign-out reaches the server, however it got there.
  const settledListeners = new Set<() => void>();
  /** The server's answer, or an ApiError for one that failed. */
  async function send(method: string, path: string, body?: unknown, scoped = false, signal?: AbortSignal, more: Readonly<Record<string, string>> = {}): Promise<Response> {
    // Nothing uses the session while a sign-out made offline is waiting (M7 PR 6d): it goes first. Until it does, a
    // request is refused as signed out, and a sign-in as unreachable, which it is.
    if (!(await finishPending())) {
      if (path.startsWith("/api/auth/")) throw new ApiError(0, "can't reach the server");
      throw new ApiError(401, "signed out on this device", SIGN_OUT_PENDING_CODE);
    }
    const headers: Record<string, string> = { ...more };
    const init: RequestInit = { method, credentials: "same-origin", headers, ...(signal === undefined ? {} : { signal }) };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      headers["content-type"] = "application/json";
    }
    if (scoped && workspace !== null) headers[WORKSPACE_HEADER] = workspace;
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, init);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw new ApiError(0, "can't reach the server");
    }
    if (!response.ok) {
      // Our routes answer { error }; Better Auth's answer { message, code }.
      const data = (await response.json().catch(() => null)) as { error?: unknown; message?: unknown; code?: unknown } | null;
      const message = reasonOf(response.status, data);
      throw new ApiError(response.status, message, typeof data?.code === "string" ? data.code : null);
    }
    return response;
  }
  async function call<T>(method: string, path: string, body?: unknown, scoped = false, signal?: AbortSignal): Promise<T> {
    const response = await send(method, path, body, scoped, signal);
    return (await response.json().catch(() => null)) as T;
  }
  const monthQuery = (month?: string) => (month === undefined ? "" : `?month=${encodeURIComponent(month)}`);
  const scoped = <T>(method: string, path: string, body?: unknown) => call<T>(method, path, body, true);
  // As uploads do, it says who the app shows as signed in: someone else may have signed in on this browser since.
  const trash = async <T>(what: string, body: unknown) =>
    (await (await send("POST", `/api/trash/${what}`, body, true, undefined, person === null ? {} : { [CHANGES_BY]: encodeURIComponent(person) })).json()) as T;
  return {
    /**
     * The workspace that sync token requests are about, and the person whose pages they open; null until one is chosen.
     * A token made for anyone else is refused as signed out, so what one person wrote is never sent as another's when
     * someone else signs in on this browser (decision 0121).
     */
    useWorkspace: (id: string | null, userId: string | null = null) => {
      workspace = id;
      person = userId;
    },
    workspace: () => workspace,
    account: () => call<Account>("GET", "/api/account"),
    requestCode: async (email: string) => void (await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })),
    signIn: async (email: string, code: string) => void (await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })),
    /**
     * Signs out on the server. If it can't be reached, the sign-out is noted, to be sent before anything else uses the
     * session (M7 PR 6d), and "pending" says so: the device is then cleared as for any sign-out. Throws when the server
     * refused, or when the note can't be kept.
     */
    signOut: async (): Promise<SignedOut> => {
      try {
        await endSession();
      } catch (error) {
        if (!unreachable(error)) throw error;
        if (!note()) throw new ApiError(0, "can't reach the server, and this device can't keep a note to tell it later");
        return "pending";
      }
      settle();
      return "done";
    },
    /** Whether a sign-out made offline is still to be sent to the server. */
    signOutPending: pending,
    /** Sends a pending sign-out now, if the server can be reached; true when none is left. */
    finishSignOut: finishPending,
    /** Calls `listener` whenever a pending sign-out reaches the server; returns the unsubscribe. */
    onSignOutSent: (listener: () => void) => {
      settledListeners.add(listener);
      return () => void settledListeners.delete(listener);
    },
    signInMethods: () => call<SignInMethods>("GET", "/api/sign-in-methods"),
    /** Google's sign-in address for this browser; the app goes there itself. */
    googleUrl: async (next: GoogleNext) => (await call<{ url: string }>("POST", "/api/auth/sign-in/social", { provider: "google", next })).url,
    /** The invite this browser is joining, after coming back from Google. */
    pendingInvite: () => call<Joined>("GET", "/api/invites/pending"),
    startInvite: (invite: string) => call<Joined>("POST", "/api/invites/start", { invite }),
    redeemInvite: (name?: string, terms?: string) => call<Joined>("POST", "/api/invites/redeem", { ...(terms === undefined ? {} : { terms }), ...(name === undefined ? {} : { name }) }),
    /** Makes a workspace on Free, with the person as its owner (decision 0129). The same `id` again answers with the one it made. */
    makeWorkspace: (input: { id: string; name: string; displayName?: string }) => call<Joined>("POST", "/api/workspaces", input),
    acceptTerms: (version: string) => call<{ accepted: string }>("POST", "/api/terms/accept", { version }),
    syncToken: async () => {
      const { token } = await scoped<{ token: string; expiresAt: string }>("POST", "/api/session/token");
      if (person !== null && !mayBeFor(token, person)) throw new ApiError(401, "someone else is signed in on this browser");
      return token;
    },
    /**
     * A new invite link to the workspace in use, for owners and admins (M2 PR 11a). It lets one person in, so a link
     * passed on can't let in more. Needs the network.
     */
    createInvite: (role: Role) => scoped<Invite>("POST", "/api/invites", { role, uses: 1 }),
    /** A page's versions, newest first, after the one given; only for people who can edit the page. */
    versions: (pageId: string, after?: string) => call<{ versions: PageVersion[]; more: boolean }>("GET", `${historyPath(pageId)}${after === undefined ? "" : `?after=${encodeURIComponent(after)}`}`),
    version: (pageId: string, id: string) => call<VersionBody>("GET", `${historyPath(pageId)}/${encodeURIComponent(id)}`),
    /** Puts a version back, for everyone who has the page open too. */
    restoreVersion: (pageId: string, id: string) => call<{ outcome: "restored" | "same" }>("POST", `${historyPath(pageId)}/${encodeURIComponent(id)}/restore`, {}),
    /** The workspace's Slack connection, for its owners and admins. */
    slack: () => scoped<SlackStatus>("GET", "/api/slack"),
    /** Slack's address to go to, to connect the workspace in use; it comes back to the members screen. */
    connectSlack: async () => (await scoped<{ url: string }>("POST", "/api/slack/connect", {})).url,
    disconnectSlack: async () => void (await scoped("DELETE", "/api/slack")),
    /** What deleting a page in the trash for good would take, with a mark to delete just that by (decision 0164). */
    lookAtTrashed: (page: string) => trash<PageLook>("look", { page }),
    /** The same for a whole trash: the workspace's pages, or the reader's own Private ones. */
    lookAtTrash: (all: "workspace" | "private") => trash<TrashLook>("look", { all }),
    /** Deletes it if it's still what was looked at; none went when it was gone already. */
    deleteForGood: (page: string, mark: string) => trash<{ deleted: number }>("delete", { page, mark }),
    /** The workspace searched by the words of its pages (M1b PR 2): the words go in the body, never the address. */
    search: (query: string, signal?: AbortSignal) => call<SearchAnswer>("POST", "/api/search", { query }, true, signal),
    /**
     * The title of the page a link card points to (M1b PR 3), read by the server; null when it found none. Only for
     * people who can edit the page, and refused past 30 an hour: either way the card keeps its address.
     */
    linkPreview: async (pageId: string, url: string) => (await call<{ title: string | null }>("POST", "/api/link-preview", { pageId, url }, true)).title,
    /**
     * A copy of a template (M1b PR 4), made on the server as this member, in the workspace in use; answers the copy's
     * top page. `requestId` names the request: sending it again answers with the same copy, never a second one.
     */
    copyTemplate: async (request: TemplateCopyRequest) => (await call<{ pageId: string }>("POST", "/api/templates", request, true)).pageId,
    /** Whether AI answers this member here, and where requests go (M6 PR 1). */
    aiStatus: () => scoped<AiStatus>("GET", "/api/ai"),
    /** This member's choice for their Private pages, where the workspace's own key or endpoint is used. */
    setAiPrivate: async (privateAllowed: boolean) => void (await scoped("PUT", "/api/ai/me", { privateAllowed })),
    aiSettings: () => scoped<AiSettings>("GET", "/api/ai/settings"),
    tokens: () => scoped<Tokens>("GET", "/api/tokens"),
    /** The workspace's plan and what it uses, for owners and admins (M7 PR 1). */
    plan: () => scoped<PlanView>("GET", "/api/plan"),
    /** A Stripe Checkout page for the plan, for owners (M7 PR 2). */
    checkout: async (plan: PlanView["plan"]) => (await scoped<{ url: string }>("POST", "/api/plan/checkout", { plan })).url,
    /** Stripe's customer portal, for owners (M7 PR 2). */
    billingPortal: async () => (await scoped<{ url: string }>("POST", "/api/plan/portal", {})).url,
    /** Deletes the workspace in use, for owners, with its name typed to confirm (M7 PR 4). */
    deleteWorkspace: async (name: string) => void (await scoped("POST", "/api/workspace/delete", { name })),
    /** Where the account is signed in (M7 PR 6b). */
    sessions: async () => (await call<{ sessions: SignedInSession[] }>("GET", "/api/account/sessions")).sessions,
    /** Ends one of the account's other sessions: that browser is signed out. */
    endSession: async (id: string) => void (await call("DELETE", `/api/account/sessions/${encodeURIComponent(id)}`)),
    /** Ends every session but this one; answers how many ended. */
    endOtherSessions: async () => (await call<{ ended: number }>("POST", "/api/account/sessions/end-all", { keepThis: true })).ended,
    /** What deleting the signed-in account would do (M7 PR 4). */
    accountDeletion: () => call<AccountDeletion>("GET", "/api/account/deletion"),
    /** Deletes the signed-in account; refused with the code `sign_in_again` unless the sign-in is recent. */
    deleteAccount: async () => void (await call("POST", "/api/account/delete", {})),
    // The OAuth consent screen (M6 PR 4a; decision 0085): the request's parameters as they came in its address.
    oauthCheck: (params: Record<string, string>) => call<OAuthCheck>("POST", "/api/oauth/authorize/check", { params }),
    oauthApprove: (params: Record<string, string>, choice: { workspaceId: string; level: TokenLevel; expiresInDays: number; refreshes: boolean }) =>
      call<{ redirect: string }>("POST", "/api/oauth/authorize/approve", { params, ...choice }),
    oauthDeny: (params: Record<string, string>) => call<{ redirect: string }>("POST", "/api/oauth/authorize/deny", { params }),
    makeToken: (input: NewToken) => scoped<MadeToken>("POST", "/api/tokens", input),
    revokeToken: async (id: string) => void (await scoped("DELETE", `/api/tokens/${encodeURIComponent(id)}`)),
    activity: (who: ActivityWho, cursor: string | null) =>
      scoped<Activity>("GET", `/api/tokens/activity?who=${who}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`),
    saveAiSettings: (change: AiSettingsChange) => scoped<AiSettings>("PUT", "/api/ai/settings", change),
    /** The models a key or endpoint offers, which also checks that it works; nothing is saved. */
    checkAi: async (own: AiOwn) => (await scoped<{ models: string[] }>("POST", "/api/ai/check", own)).models,
    saveAiKey: (own: AiOwn & { model: string }) => scoped<AiSettings>("POST", "/api/ai/key", own),
    /** The models the saved key or endpoint offers; the server has both, so neither is sent. */
    aiModels: async () => (await scoped<{ models: string[] }>("GET", "/api/ai/models")).models,
    saveAiModel: (model: string) => scoped<AiSettings>("PUT", "/api/ai/model", { model }),
    /** Back to managed AI, forgetting the key or endpoint. */
    forgetAiKey: () => scoped<AiSettings>("DELETE", "/api/ai/key"),
    aiUsage: (month?: string) => scoped<AiMonth>("GET", `/api/ai/usage${monthQuery(month)}`),
    aiUsageCsv: async (month?: string) => (await send("GET", `/api/ai/usage.csv${monthQuery(month)}`, undefined, true)).text(),
    /**
     * Asks for an inline answer (M6 PR 1), calling `onLine` with each line as it comes. Resolves when the answer ends;
     * refusals before it starts throw an ApiError, and aborting `signal` stops it at the provider too.
     */
    askInline: async (request: InlineRequest, signal: AbortSignal, onLine: (line: InlineLine) => void): Promise<void> =>
      readLines(await send("POST", "/api/ai/inline", request, true, signal), signal, onLine),
    /** Asks chat (M6 PR 2c), as `askInline` asks: its lines are text, the tools it uses, pages it read and proposals. */
    askChat: async ({ stands = false, ...request }: ChatRequest, signal: AbortSignal, onLine: (line: ChatLine) => void): Promise<void> =>
      readLines(await send("POST", "/api/ai/chat", request, true, signal, { ...CHAT_SHOWS, [NUMBERS_HEADER]: ownLocale(), [TODAY_HEADER]: localDay(), ...(stands ? { [STANDS_HEADER]: "yes" } : {}) }), signal, onLine),
    /** Makes a change chat proposed, as the person, now; a 409 says the page changed since. */
    applyChat: (request: ApplyRequest) => scoped<Record<string, string>>("POST", "/api/ai/apply", request),
    /** A token for PowerSync (M2 PR 9a). It names only the account, so it needs no workspace. */
    powersyncToken: () => call<{ token: string; expiresAt: string }>("POST", "/api/powersync/token"),
  };
}

/** Reads an answer's lines as they come, until it ends. */
async function readLines<T>(response: Response, signal: AbortSignal, onLine: (line: T) => void): Promise<void> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  // A line that isn't whole JSON (the connection broke mid-line) ends the answer as broken off, in our words.
  const parse = (line: string): T => {
    try {
      return JSON.parse(line) as T;
    } catch {
      throw new ApiError(502, "the answer broke off: try again");
    }
  };
  let pending = "";
  for (;;) {
    let chunk: ReadableStreamReadResult<string>;
    try {
      chunk = await reader.read();
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ApiError(0, "can't reach the server");
    }
    if (chunk.done) break;
    pending += chunk.value;
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) if (line.trim() !== "") onLine(parse(line));
  }
  if (pending.trim() !== "") onLine(parse(pending));
}
