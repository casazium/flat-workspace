import { createServer, type IncomingMessage, type Server } from "node:http";

/**
 * A stand-in for Slack in the end-to-end tests (M5 PR 5): its page that asks whether to let the app in, and the five
 * API calls apps/server makes, answering as Slack's documentation says. Each yes is a Slack team of its own. Everyone
 * is in it under the address they sign in with here. `GET /sent?to=<address>` gives the messages someone got, and
 * `POST /remove?team=<name>` removes the app from a team, as someone there could.
 */
export const SLACK_PORT = 4324;
export const SLACK_STAND_IN = `http://127.0.0.1:${SLACK_PORT}`;
export const SLACK_ENV = { SLACK_URL: SLACK_STAND_IN, SLACK_CLIENT_ID: "100.200", SLACK_CLIENT_SECRET: "e2e-client-secret", SLACK_TOKEN_KEY: Buffer.alloc(32, 5).toString("base64") };

export type SentToSlack = { to: string; team: string; text: string; blocks: unknown };

async function bodyOf(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}
const escaped = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export function startSlack(port = SLACK_PORT): Server {
  let teams = 0;
  /** The team each live token is for. */
  const tokens = new Map<string, string>();
  const sent: SentToSlack[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", SLACK_STAND_IN);
      const json = (answer: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      if (url.pathname === "/oauth/v2/authorize") {
        const [back, state] = [url.searchParams.get("redirect_uri") ?? "", url.searchParams.get("state") ?? ""];
        const to = (answer: Record<string, string>) => escaped(`${back}?${new URLSearchParams({ ...answer, state })}`);
        response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Slack stand-in</title><h1>Let this app into Team ${++teams}?</h1><a href="${to({ code: `code-${teams}` })}">Allow</a> <a href="${to({ error: "access_denied" })}">Cancel</a>`);
        return;
      }
      if (url.pathname === "/sent") return void json(sent.filter((m) => m.to === url.searchParams.get("to")));
      if (url.pathname === "/remove") {
        for (const [token, team] of tokens) if (team === url.searchParams.get("team")) tokens.delete(token);
        return void json({ ok: true });
      }
      const body = await bodyOf(request);
      if (url.pathname === "/api/oauth.v2.access") {
        const n = /^code-(\d+)$/.exec(new URLSearchParams(body).get("code") ?? "")?.[1];
        const basic = Buffer.from((request.headers.authorization ?? "").replace("Basic ", ""), "base64").toString();
        if (n === undefined || basic !== `${SLACK_ENV.SLACK_CLIENT_ID}:${SLACK_ENV.SLACK_CLIENT_SECRET}`) return void json({ ok: false, error: "invalid_code" });
        tokens.set(`xoxb-${n}`, `Team ${n}`);
        return void json({ ok: true, access_token: `xoxb-${n}`, token_type: "bot", team: { id: `T${n}`, name: `Team ${n}` } });
      }
      const token = (request.headers.authorization ?? "").replace("Bearer ", "");
      const team = tokens.get(token);
      if (team === undefined) return void json({ ok: false, error: "account_inactive" });
      switch (url.pathname) {
        case "/api/users.lookupByEmail":
          return void json({ ok: true, user: { id: `U:${new URLSearchParams(body).get("email")}`, deleted: false, is_bot: false } });
        case "/api/chat.postMessage": {
          const message = JSON.parse(body) as { channel: string; text: string; blocks: unknown };
          sent.push({ to: message.channel.replace("U:", ""), team, text: message.text, blocks: message.blocks });
          return void json({ ok: true, ts: "1" });
        }
        case "/api/auth.revoke":
          tokens.delete(token);
          return void json({ ok: true, revoked: true });
        default:
          return void json({ ok: false, error: "unknown_method" });
      }
    })();
  });
  server.listen(port, "127.0.0.1");
  return server;
}
