import type { SlackContent } from "@workspace/notify";

/**
 * Slack's Web API, the five calls we make, with `fetch` and no SDK (docs/design/m5-comments.md, "Slack"; M5 PR 5;
 * decision 0069). Slack answers most failures with a 200 and `ok: false`, so every answer's body is read. Nothing here
 * logs, and no error carries a token, an address or a message.
 */

/** What the app may do: send messages as itself, and find a person by the address they sign in with. */
export const SLACK_SCOPES = ["chat:write", "users:read", "users:read.email"] as const;
export const SLACK_URL = "https://slack.com";
/** A call that takes longer is given up. A message takes two, well inside its lease (notification-delivery.ts). */
export const SLACK_TIMEOUT_MS = 10_000;
/** How long to wait when Slack says to slow down but not for how long, and the longest wait believed, in seconds. */
export const DEFAULT_WAIT_S = 60;
export const MAX_WAIT_S = 3600;

export class SlackError extends Error {
  override name = "SlackError";
  /** Slack's error code, such as `token_revoked`, or `http_503` where it gave none. */
  readonly code: string;
  /** How long Slack asked us to wait, when it's our rate that it refused. */
  readonly waitS: number | null;
  constructor(code: string, waitS: number | null = null) {
    super(`Slack answered ${code}`);
    this.code = code;
    this.waitS = waitS;
  }
}

/** A bot's token for one Slack team. */
export type Grant = { readonly token: string; readonly teamId: string; readonly teamName: string };
export type SlackApi = ReturnType<typeof slackApi>;
export type SlackApiOptions = { readonly clientId: string; readonly clientSecret: string; readonly url?: string; readonly fetcher?: typeof fetch };

type Answer = Record<string, unknown>;
const isObject = (value: unknown): value is Answer => typeof value === "object" && value !== null;
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

export function slackApi({ clientId, clientSecret, url = SLACK_URL, fetcher = fetch }: SlackApiOptions) {
  async function call(method: string, authorization: string, body: URLSearchParams | object): Promise<Answer> {
    const form = body instanceof URLSearchParams;
    const response = await fetcher(`${url}/api/${method}`, {
      method: "POST",
      headers: { authorization, "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8" },
      body: form ? body.toString() : JSON.stringify(body),
      // A redirect would take the token somewhere else.
      redirect: "error",
      signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
    });
    const answer: unknown = await response.json().catch(() => null);
    const code = isObject(answer) && typeof answer["error"] === "string" && /^[a-z0-9_]{1,64}$/.test(answer["error"]) ? answer["error"] : `http_${response.status}`;
    if (response.status === 429 || code === "ratelimited" || code === "rate_limited") {
      const asked = Number(response.headers.get("retry-after") ?? DEFAULT_WAIT_S);
      throw new SlackError("ratelimited", Number.isFinite(asked) && asked > 0 ? Math.min(Math.ceil(asked), MAX_WAIT_S) : DEFAULT_WAIT_S);
    }
    if (!response.ok || !isObject(answer) || answer["ok"] !== true) throw new SlackError(code);
    return answer;
  }
  const bearer = (token: string) => `Bearer ${token}`;

  return {
    /** Where an owner or admin goes to let the app into their Slack team. */
    authorizeUrl: (state: string, redirectUri: string): string => `${url}/oauth/v2/authorize?${new URLSearchParams({ client_id: clientId, scope: SLACK_SCOPES.join(","), redirect_uri: redirectUri, state })}`,

    /** Trades the code Slack sent them back with for the bot's token. */
    exchange: async (code: string, redirectUri: string): Promise<Grant> => {
      const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
      const answer = await call("oauth.v2.access", basic, new URLSearchParams({ code, redirect_uri: redirectUri }));
      const team = answer["team"];
      // Installed on a whole Enterprise organization, there is no one team to send to.
      if (!isObject(team) || !isText(team["id"])) throw new SlackError("no_team");
      if (answer["token_type"] !== "bot" || !isText(answer["access_token"])) throw new SlackError("no_bot_token");
      // With token rotation on, this token would stop working in hours (deploy/slack/manifest.json turns it off).
      if (answer["expires_in"] !== undefined) throw new SlackError("token_rotation_on");
      return { token: answer["access_token"], teamId: team["id"], teamName: isText(team["name"]) ? team["name"].slice(0, 200) : "Slack" };
    },

    /** The Slack user with this address, or null: nobody has it, or they were deactivated, or it's an app's. */
    findUser: async (token: string, email: string): Promise<string | null> => {
      let answer: Answer;
      try {
        answer = await call("users.lookupByEmail", bearer(token), new URLSearchParams({ email }));
      } catch (error) {
        if (error instanceof SlackError && error.code === "users_not_found") return null;
        throw error;
      }
      const user = answer["user"];
      if (!isObject(user) || !isText(user["id"])) throw new SlackError("no_user");
      return user["deleted"] === true || user["is_bot"] === true ? null : user["id"];
    },

    /** Sends a direct message: Slack opens the conversation between the app and the person itself. */
    send: async (token: string, userId: string, { text, blocks }: SlackContent): Promise<void> => {
      // Links lead into the app, where a preview would only show its sign-in page.
      await call("chat.postMessage", bearer(token), { channel: userId, text, blocks, unfurl_links: false, unfurl_media: false });
    },

    revoke: async (token: string): Promise<void> => void (await call("auth.revoke", bearer(token), new URLSearchParams())),
  };
}
