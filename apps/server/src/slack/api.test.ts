import { describe, expect, it, vi } from "vitest";
import { DEFAULT_WAIT_S, MAX_WAIT_S, slackApi, SlackError, SLACK_SCOPES, SLACK_TIMEOUT_MS } from "./api.ts";

/** Slack's Web API as we call it (M5 PR 5; decision 0069), against a fetch that answers as its documentation says. */
type Call = { url: string; init: RequestInit };
function setup(answer: unknown, { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {}) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer), { status, headers });
  }) as unknown as typeof fetch;
  return { calls, api: slackApi({ clientId: "1.2", clientSecret: "s:cret", fetcher }) };
}
const GRANT = { ok: true, access_token: "xoxb-1", token_type: "bot", scope: "chat:write", bot_user_id: "B", team: { id: "T1", name: "Acme" }, enterprise: null };
const header = (call: Call, name: string) => new Headers(call.init.headers).get(name);
const code = (work: Promise<unknown>) => work.then(() => "no error", (e: unknown) => (e instanceof SlackError ? [e.code, e.waitS] : e));

describe("positive", () => {
  it("asks for three scopes and no more, with the state and where to come back to", () => {
    const url = new URL(setup({}).api.authorizeUrl("st.ate", "https://app.test/api/slack/callback"));
    expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "1.2", scope: "chat:write,users:read,users:read.email", redirect_uri: "https://app.test/api/slack/callback", state: "st.ate" });
    expect(SLACK_SCOPES).toHaveLength(3);
  });

  it("trades a code for the bot's token, its credentials in the header and not the body", async () => {
    const { api, calls } = setup(GRANT);
    expect(await api.exchange("c0de", "https://app.test/cb")).toEqual({ token: "xoxb-1", teamId: "T1", teamName: "Acme" });
    expect(calls[0]!.url).toBe("https://slack.com/api/oauth.v2.access");
    expect(Buffer.from(header(calls[0]!, "authorization")!.replace("Basic ", ""), "base64").toString()).toBe("1.2:s%3Acret");
    expect(header(calls[0]!, "content-type")).toBe("application/x-www-form-urlencoded");
    expect(calls[0]!.init.body).toBe("code=c0de&redirect_uri=https%3A%2F%2Fapp.test%2Fcb");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error" });
  });

  it("finds a person by address, in the body and never the URL", async () => {
    const { api, calls } = setup({ ok: true, user: { id: "U1", deleted: false, is_bot: false } });
    expect(await api.findUser("xoxb-1", "ben+x@example.test")).toBe("U1");
    expect(calls[0]!.url).toBe("https://slack.com/api/users.lookupByEmail");
    expect(calls[0]!.init.body).toBe("email=ben%2Bx%40example.test");
    expect(header(calls[0]!, "authorization")).toBe("Bearer xoxb-1");
  });

  it("sends a message to a person, with no previews of its links", async () => {
    const { api, calls } = setup({ ok: true, ts: "1" });
    await api.send("xoxb-1", "U1", { text: "hé", blocks: [] });
    expect(calls[0]!.url).toBe("https://slack.com/api/chat.postMessage");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ channel: "U1", text: "hé", blocks: [], unfurl_links: false, unfurl_media: false });
    expect(header(calls[0]!, "content-type")).toBe("application/json; charset=utf-8");
  });

  it("hands a token back", async () => {
    const { api, calls } = setup({ ok: true, revoked: true });
    await api.revoke("xoxb-1");
    expect([calls[0]!.url, header(calls[0]!, "authorization")]).toEqual(["https://slack.com/api/auth.revoke", "Bearer xoxb-1"]);
  });
});

describe("negative", () => {
  it("reads a failure from the body, though Slack says 200", async () => {
    expect(await code(setup({ ok: false, error: "token_revoked" }).api.send("t", "U", { text: "", blocks: [] }))).toEqual(["token_revoked", null]);
    expect(await code(setup({ ok: false, error: "invalid_code" }).api.exchange("c", "r"))).toEqual(["invalid_code", null]);
  });

  it("finds nobody for an unknown address, someone deactivated, or an app", async () => {
    expect(await setup({ ok: false, error: "users_not_found" }).api.findUser("t", "a@b")).toBeNull();
    expect(await setup({ ok: true, user: { id: "U1", deleted: true } }).api.findUser("t", "a@b")).toBeNull();
    expect(await setup({ ok: true, user: { id: "U1", is_bot: true } }).api.findUser("t", "a@b")).toBeNull();
    // Any other failure says nothing about the person.
    expect(await code(setup({ ok: false, error: "missing_scope" }).api.findUser("t", "a@b"))).toEqual(["missing_scope", null]);
  });

  it("refuses an install with no one team, no bot token, or a token that would expire in hours", async () => {
    const refused = (over: object) => code(setup({ ...GRANT, ...over }).api.exchange("c", "r"));
    expect(await refused({ team: null, is_enterprise_install: true })).toEqual(["no_team", null]);
    expect(await refused({ team: { name: "Acme" } })).toEqual(["no_team", null]);
    expect(await refused({ token_type: "user" })).toEqual(["no_bot_token", null]);
    expect(await refused({ access_token: "" })).toEqual(["no_bot_token", null]);
    expect(await refused({ expires_in: 43200 })).toEqual(["token_rotation_on", null]);
  });

  it("names an answer that isn't Slack's by its status, and keeps nothing of it", async () => {
    expect(await code(setup("<html>down</html>", { status: 503 }).api.revoke("t"))).toEqual(["http_503", null]);
    expect(await code(setup("<html>hm</html>").api.revoke("t"))).toEqual(["http_200", null]);
    expect(await code(setup({ ok: true, revoked: true }, { status: 500 }).api.revoke("t"))).toEqual(["http_500", null]);
    expect(await code(setup({ ok: false, error: "no ben@example.test\nhere" }).api.revoke("t"))).toEqual(["http_200", null]);
    expect(await code(setup({ ok: true, user: {} }).api.findUser("t", "a@b"))).toEqual(["no_user", null]);
  });
});

describe("edge cases", () => {
  it("waits as long as Slack asks when it's told to slow down, within reason", async () => {
    const limited = (after?: string) => code(setup({ ok: false, error: "ratelimited" }, { status: 429, headers: after === undefined ? {} : { "retry-after": after } }).api.revoke("t"));
    expect(await limited("30")).toEqual(["ratelimited", 30]);
    expect(await limited("0.2")).toEqual(["ratelimited", 1]);
    expect(await limited(`${MAX_WAIT_S + 1}`)).toEqual(["ratelimited", MAX_WAIT_S]);
    for (const odd of [undefined, "soon", "0", "-5"]) expect(await limited(odd), odd).toEqual(["ratelimited", DEFAULT_WAIT_S]);
    // The same said with a 200, and a 429 with no body to read.
    expect(await code(setup({ ok: false, error: "ratelimited" }).api.revoke("t"))).toEqual(["ratelimited", DEFAULT_WAIT_S]);
    expect(await code(setup("", { status: 429, headers: { "retry-after": "7" } }).api.revoke("t"))).toEqual(["ratelimited", 7]);
  });

  it("cuts a very long team name, and names a team that has none", async () => {
    expect((await setup({ ...GRANT, team: { id: "T1", name: "x".repeat(500) } }).api.exchange("c", "r")).teamName).toHaveLength(200);
    expect((await setup({ ...GRANT, team: { id: "T1" } }).api.exchange("c", "r")).teamName).toBe("Slack");
  });

  it("gives up on a call that hangs", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { calls, api } = setup({ ok: true });
    await api.revoke("t");
    expect(timeout).toHaveBeenCalledWith(SLACK_TIMEOUT_MS);
    expect(calls[0]!.init.signal).toBe(timeout.mock.results[0]!.value);
    timeout.mockRestore();
  });
});
