import { describe, expect, it } from "vitest";
import { ApiError, createApi, WORKSPACE_HEADER } from "./api.ts";

type Seen = { url: string; init: RequestInit };
function server(status: number, body: unknown, seen: Seen[] = []) {
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(body === undefined ? "not json" : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return createApi(fetcher, "https://app.test");
}
const headers = (s: Seen) => s.init.headers as Record<string, string>;

describe("positive", () => {
  it("sends JSON with the session cookie and returns the payload", async () => {
    const seen: Seen[] = [];
    const api = server(200, { page: { id: "p_1" } }, seen);
    api.useWorkspace("w_1");
    expect(await api.createPage({ title: "Hi" })).toEqual({ id: "p_1" });
    expect(seen[0]!.url).toBe("https://app.test/api/pages");
    expect(seen[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", body: '{"title":"Hi"}', headers: { "content-type": "application/json", [WORKSPACE_HEADER]: "w_1" } });
  });

  it("calls each endpoint with the right method, path and body", async () => {
    const seen: Seen[] = [];
    const api = server(200, { pages: [], ids: [], page: {}, token: "t", expiresAt: "x", members: [], user: {}, workspaces: [], workspace: {}, role: "member" }, seen);
    await api.account();
    await api.requestCode("ada@example.test");
    await api.signIn("ada@example.test", "12345678");
    await api.startInvite("SECRET");
    await api.redeemInvite("Ada");
    await api.redeemInvite();
    await api.signOut();
    expect(await api.syncToken()).toBe("t");
    await api.members();
    await api.listPages();
    await api.listPages(true);
    await api.updatePage("p/1", { title: "x" });
    await api.trashPage("p_1");
    await api.restorePage("p_1");
    await api.signInMethods();
    await api.pendingInvite();
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")}`)).toEqual([
      "GET /api/account",
      "POST /api/auth/email-otp/send-verification-otp",
      "POST /api/auth/sign-in/email-otp",
      "POST /api/invites/start",
      "POST /api/invites/redeem",
      "POST /api/invites/redeem",
      "POST /api/auth/sign-out",
      "POST /api/session/token",
      "GET /api/members",
      "GET /api/pages",
      "GET /api/pages?trashed=true",
      "PATCH /api/pages/p%2F1",
      "POST /api/pages/p_1/trash",
      "POST /api/pages/p_1/restore",
      "GET /api/sign-in-methods",
      "GET /api/invites/pending",
    ]);
    expect(seen.map((s) => s.init.body)).toEqual([
      undefined,
      '{"email":"ada@example.test","type":"sign-in"}',
      '{"email":"ada@example.test","otp":"12345678"}',
      '{"invite":"SECRET"}',
      '{"name":"Ada"}',
      "{}",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      '{"title":"x"}',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("names the chosen workspace on page, member and token requests only", async () => {
    const seen: Seen[] = [];
    const api = server(200, { pages: [], token: "t", expiresAt: "x", members: [], user: {}, workspaces: [] }, seen);
    expect(api.workspace()).toBeNull();
    api.useWorkspace("w_2");
    expect(api.workspace()).toBe("w_2");
    await api.listPages();
    await api.members();
    await api.syncToken();
    await api.account();
    await api.signOut();
    // PowerSync's token names only the account (M2 PR 9a), so it goes without the workspace.
    expect(await api.powersyncToken()).toMatchObject({ token: "t", expiresAt: "x" });
    expect(seen.map((s) => headers(s)[WORKSPACE_HEADER] ?? null)).toEqual(["w_2", "w_2", "w_2", null, null, null]);
    expect(seen.at(-1)).toMatchObject({ url: "https://app.test/api/powersync/token", init: { method: "POST" } });
  });
});

describe("positive, Google", () => {
  it("asks for Google's address with where to come back to, and returns it", async () => {
    const seen: Seen[] = [];
    const api = server(200, { url: "https://accounts.google.com/o/oauth2/v2/auth?state=s", redirect: false }, seen);
    expect(await api.googleUrl("invite")).toBe("https://accounts.google.com/o/oauth2/v2/auth?state=s");
    expect(seen[0]!.url).toBe("https://app.test/api/auth/sign-in/social");
    expect(seen[0]!.init.body).toBe('{"provider":"google","next":"invite"}');
  });
});

describe("negative", () => {
  it("turns an error response into an ApiError with the server's message and status", async () => {
    const error = await server(401, { error: "sign in first" })
      .account()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, message: "sign in first", code: null });
  });

  it("reads Better Auth's message and code", async () => {
    await expect(server(400, { message: "Invalid OTP", code: "INVALID_OTP" }).signIn("a@b.test", "1")).rejects.toMatchObject({ status: 400, message: "Invalid OTP", code: "INVALID_OTP" });
  });

  it("reports an unreachable server as status 0", async () => {
    const api = createApi((async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch);
    await expect(api.account()).rejects.toMatchObject({ status: 0, message: "can't reach the server" });
  });

  it("sends no workspace before one is chosen, or after it is cleared", async () => {
    const seen: Seen[] = [];
    const api = server(200, { pages: [] }, seen);
    await api.listPages();
    api.useWorkspace("w_1");
    api.useWorkspace(null);
    await api.listPages();
    expect(seen.map((s) => WORKSPACE_HEADER in headers(s))).toEqual([false, false]);
  });
});

describe("edge cases", () => {
  it("uses a generic message when an error body isn't JSON or has no usable message", async () => {
    await expect(server(502, undefined).account()).rejects.toMatchObject({ status: 502, message: "request failed (502)", code: null });
    await expect(server(500, { error: 42, message: 7, code: 3 }).account()).rejects.toMatchObject({ message: "request failed (500)", code: null });
  });

  it("prefers our message to Better Auth's when an answer has both", async () => {
    await expect(server(429, { error: "too many codes", message: "other" }).requestCode("a@b.test")).rejects.toMatchObject({ message: "too many codes" });
  });

  it("uses the global fetch and a same-origin path by default", async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response('{"user":{},"workspaces":[]}', { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await createApi().account();
    } finally {
      globalThis.fetch = original;
    }
    expect(urls).toEqual(["/api/account"]);
  });
});
