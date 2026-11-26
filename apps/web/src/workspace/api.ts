/**
 * The web app's client for apps/server (M1 plan, PR 4). Same-origin requests with the session cookie; errors become
 * an ApiError carrying the status, so the app can tell "sign in first" (401) from the rest.
 */
export type Me = { user: { id: string; name: string }; workspace: { id: string; name: string } };
export type Page = { id: string; parentId: string | null; title: string; icon: string | null; sortKey: string; trashedAt: string | null };
export type NewPage = { title?: string; icon?: string | null; parentId?: string | null };
export type PageChange = { title?: string; icon?: string | null };

export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Api = ReturnType<typeof createApi>;

export function createApi(fetcher: typeof fetch = (...args) => fetch(...args), base = "") {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = { method, credentials: "same-origin", headers: {} };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "content-type": "application/json" };
    }
    let response: Response;
    try {
      response = await fetcher(`${base}${path}`, init);
    } catch {
      throw new ApiError(0, "can't reach the server");
    }
    const data = (await response.json().catch(() => null)) as { error?: unknown } | null;
    if (!response.ok) throw new ApiError(response.status, typeof data?.error === "string" ? data.error : `request failed (${response.status})`);
    return data as T;
  }
  return {
    me: () => call<Me>("GET", "/api/me"),
    acceptInvite: (invite: string, name: string) => call<Me>("POST", "/api/invites/accept", { invite, name }),
    syncToken: async () => (await call<{ token: string; expiresAt: string }>("POST", "/api/session/token")).token,
    signOut: () => call<{ signedOut: true }>("POST", "/api/sign-out"),
    members: async () => (await call<{ members: Array<{ id: string; name: string }> }>("GET", "/api/members")).members,
    listPages: async (trashed = false) => (await call<{ pages: Page[] }>("GET", `/api/pages${trashed ? "?trashed=true" : ""}`)).pages,
    createPage: async (page: NewPage = {}) => (await call<{ page: Page }>("POST", "/api/pages", page)).page,
    updatePage: async (id: string, change: PageChange) => (await call<{ page: Page }>("PATCH", `/api/pages/${encodeURIComponent(id)}`, change)).page,
    trashPage: async (id: string) => (await call<{ ids: string[] }>("POST", `/api/pages/${encodeURIComponent(id)}/trash`)).ids,
    restorePage: async (id: string) => (await call<{ ids: string[] }>("POST", `/api/pages/${encodeURIComponent(id)}/restore`)).ids,
  };
}
