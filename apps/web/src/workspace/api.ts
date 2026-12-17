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
export type Account = { user: { id: string; email: string; name: string | null }; workspaces: Array<{ id: string; name: string; role: Role }>; /** What this server can do that an earlier one couldn't (M1b PR 1); absent on an earlier one. */ features?: readonly string[] };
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
  action: "create_page" | "move_page" | "trash_page" | "create_row" | "update_row" | "trash_row";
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
  usage: { members: number; guests: number; storageBytes: number };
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

/** One message of a chat, as the server takes the conversation back: words only (M6 PR 2c). */
export type ChatMessage = { role: "user" | "assistant"; text: string };
export type ChatRequest = { chatId: string; pageId: string | null; messages: ChatMessage[] };
/** A change chat proposes: the input Apply takes, and what it would do. */
export type ChatProposal = { id: string; tool: "edit_page" | "create_page" | "create_row" | "update_row"; input: Record<string, unknown>; preview: ProposalPreview };
export type ProposalPreview =
  | { page: { id: string; title: string }; markdown: string; removed: string | null }
  | { parent: { id: string; title: string } | null; private: boolean; title: string; markdown: string }
  | { database: { id: string; title: string }; row: { id: string; title: string } | null; title: string | null; cells: Array<{ propertyId: string; name: string; type: string; value: unknown; shown: string }> };
export type ChatLine =
  | { type: "text"; text: string }
  /** A fallback model took over: the text since the round began is dropped. */
  | { type: "restart" }
  | { type: "step"; tool: string }
  | { type: "cite"; pageId: string; title: string }
  | { type: "proposal"; proposal: ChatProposal }
  | { type: "done"; stop: string }
  | { type: "error"; code: string; message: string; retryAfterS?: number };
export type ApplyRequest = { chatId: string; tool: ChatProposal["tool"]; input: Record<string, unknown>; idempotencyKey: string };

export const WORKSPACE_HEADER = "x-workspace-id";
/** Digits in an emailed sign-in code (apps/server's CODE_DIGITS). */
export const CODE_DIGITS = 8;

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

export type Api = ReturnType<typeof createApi>;

/** Where a template's copy goes, the day it's made on (the person's own), and the id that makes asking twice safe. */
export type TemplateCopyRequest = { requestId: string; template: string; destination: "top" | "private" | "page"; parentId?: string; today: string };

export function createApi(fetcher: typeof fetch = (...args) => fetch(...args), base = "") {
  let workspace: string | null = null;
  /** The server's answer, or an ApiError for one that failed. */
  async function send(method: string, path: string, body?: unknown, scoped = false, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {};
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
      const message = typeof data?.error === "string" ? data.error : typeof data?.message === "string" ? data.message : `request failed (${response.status})`;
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
  return {
    /** The workspace that sync token requests are about; null until one is chosen. */
    useWorkspace: (id: string | null) => {
      workspace = id;
    },
    workspace: () => workspace,
    account: () => call<Account>("GET", "/api/account"),
    requestCode: async (email: string) => void (await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })),
    signIn: async (email: string, code: string) => void (await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })),
    signOut: async () => void (await call("POST", "/api/auth/sign-out")),
    signInMethods: () => call<SignInMethods>("GET", "/api/sign-in-methods"),
    /** Google's sign-in address for this browser; the app goes there itself. */
    googleUrl: async (next: GoogleNext) => (await call<{ url: string }>("POST", "/api/auth/sign-in/social", { provider: "google", next })).url,
    /** The invite this browser is joining, after coming back from Google. */
    pendingInvite: () => call<Joined>("GET", "/api/invites/pending"),
    startInvite: (invite: string) => call<Joined>("POST", "/api/invites/start", { invite }),
    redeemInvite: (name?: string) => call<Joined>("POST", "/api/invites/redeem", name === undefined ? {} : { name }),
    syncToken: async () => (await scoped<{ token: string; expiresAt: string }>("POST", "/api/session/token")).token,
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
    askChat: async (request: ChatRequest, signal: AbortSignal, onLine: (line: ChatLine) => void): Promise<void> =>
      readLines(await send("POST", "/api/ai/chat", request, true, signal), signal, onLine),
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
