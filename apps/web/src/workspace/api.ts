/**
 * The web app's client for apps/server (M1 plan, PR 4; accounts in M2 PR 5b). Same-origin requests with the session
 * cookie; errors become an ApiError carrying the status, so the app can tell "sign in first" (401) from the rest.
 *
 * Accounts sign in with an emailed code. Page, member and token requests name one workspace in the `x-workspace-id`
 * header: `useWorkspace` sets it once the app has chosen which workspace to open.
 */
export type Role = "owner" | "admin" | "member" | "guest";
export type Me = { user: { id: string; name: string }; workspace: { id: string; name: string } };
export type Account = { user: { id: string; email: string; name: string | null }; workspaces: Array<{ id: string; name: string; role: Role }> };
export type Joined = { workspace: { id: string; name: string }; role: Role };
export type Page = { id: string; parentId: string | null; title: string; icon: string | null; sortKey: string; trashedAt: string | null };
export type NewPage = { title?: string; icon?: string | null; parentId?: string | null };
export type PageChange = { title?: string; icon?: string | null };
/** How this server lets people sign in. */
export type SignInMethods = { code: boolean; google: boolean };
/** Where Google sends the person back to: the workspace, or the invite they were joining (M2 PR 7). */
export type GoogleNext = "workspace" | "invite";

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

export type Api = ReturnType<typeof createApi>;

export function createApi(fetcher: typeof fetch = (...args) => fetch(...args), base = "") {
  let workspace: string | null = null;
  async function call<T>(method: string, path: string, body?: unknown, scoped = false): Promise<T> {
    const headers: Record<string, string> = {};
    const init: RequestInit = { method, credentials: "same-origin", headers };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      headers["content-type"] = "application/json";
    }
    if (scoped && workspace !== null) headers[WORKSPACE_HEADER] = workspace;
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, init);
    } catch {
      throw new ApiError(0, "can't reach the server");
    }
    // Our routes answer { error }; Better Auth's answer { message, code }.
    const data = (await response.json().catch(() => null)) as { error?: unknown; message?: unknown; code?: unknown } | null;
    if (!response.ok) {
      const message = typeof data?.error === "string" ? data.error : typeof data?.message === "string" ? data.message : `request failed (${response.status})`;
      throw new ApiError(response.status, message, typeof data?.code === "string" ? data.code : null);
    }
    return data as T;
  }
  const scoped = <T>(method: string, path: string, body?: unknown) => call<T>(method, path, body, true);
  return {
    /** The workspace that page, member and token requests are about; null until one is chosen. */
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
    /** A token for PowerSync (M2 PR 9a). It names only the account, so it needs no workspace. */
    powersyncToken: () => call<{ token: string; expiresAt: string }>("POST", "/api/powersync/token"),
    members: async () => (await scoped<{ members: Array<{ id: string; name: string }> }>("GET", "/api/members")).members,
    listPages: async (trashed = false) => (await scoped<{ pages: Page[] }>("GET", `/api/pages${trashed ? "?trashed=true" : ""}`)).pages,
    createPage: async (page: NewPage = {}) => (await scoped<{ page: Page }>("POST", "/api/pages", page)).page,
    updatePage: async (id: string, change: PageChange) => (await scoped<{ page: Page }>("PATCH", `/api/pages/${encodeURIComponent(id)}`, change)).page,
    trashPage: async (id: string) => (await scoped<{ ids: string[] }>("POST", `/api/pages/${encodeURIComponent(id)}/trash`)).ids,
    restorePage: async (id: string) => (await scoped<{ ids: string[] }>("POST", `/api/pages/${encodeURIComponent(id)}/restore`)).ids,
  };
}
