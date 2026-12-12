import { escapeHtml } from "@workspace/notify";
import type { FastifyInstance, FastifyReply } from "fastify";
import { createHmac, timingSafeEqual } from "node:crypto";
import type pg from "pg";
import { setEmail } from "./upload/notifications.ts";

/**
 * The unsubscribe link in every notification email (docs/design/m5-comments.md, "Email"; M5 PR 3; decision 0067). It
 * needs no sign-in: its token names a person and a workspace and is signed, and all it can do is turn that email off.
 * Opening it only shows a button, because mail scanners open links; the button, and a mail app's own unsubscribe
 * (RFC 8058), post to it.
 */
export type Subscription = { readonly userId: string; readonly workspaceId: string };

export const UNSUBSCRIBE_PATH = "/api/email/unsubscribe";

/** A key of its own from the server's secret, so this signature can't stand in for another. */
const sign = (secret: string, payload: string) => createHmac("sha256", createHmac("sha256", secret).update("notification-email-unsubscribe").digest()).update(payload).digest();

export function unsubscribeToken(secret: string, { userId, workspaceId }: Subscription): string {
  const payload = [userId, workspaceId].map((id) => Buffer.from(id, "utf8").toString("base64url")).join(".");
  return `${payload}.${sign(secret, payload).toString("base64url")}`;
}

/** Who a token is for, or null if it isn't one of ours. Tokens don't expire: an old email's link still works. */
export function readUnsubscribeToken(secret: string, token: string): Subscription | null {
  const match = /^([\w-]+)\.([\w-]+)\.([\w-]{43})$/.exec(token);
  if (match === null) return null;
  const [, user, workspace, signature] = match as unknown as [string, string, string, string];
  if (!timingSafeEqual(Buffer.from(signature, "base64url"), sign(secret, `${user}.${workspace}`))) return null;
  return { userId: Buffer.from(user, "base64url").toString("utf8"), workspaceId: Buffer.from(workspace, "base64url").toString("utf8") };
}

export const unsubscribeUrl = (publicUrl: string, secret: string, who: Subscription): string => `${publicUrl}${UNSUBSCRIBE_PATH}?t=${unsubscribeToken(secret, who)}`;

function page(reply: FastifyReply, status: number, title: string, body: string) {
  return reply
    .status(status)
    .headers({
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    })
    .type("text/html; charset=utf-8")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1c2326}button{font:inherit;padding:.5rem 1rem}a{color:#1f6f5c}</style></head><body><h1>${title}</h1>${body}</body></html>`,
    );
}

export function registerUnsubscribe(app: FastifyInstance, { pool, secret }: { pool: pg.Pool; secret: string }): void {
  const query = { schema: { querystring: { type: "object", required: ["t"], properties: { t: { type: "string", maxLength: 1000 } } } } };
  type Query = { Querystring: { t: string } };
  const workspaceName = async (who: Subscription | null) =>
    who === null ? undefined : (await pool.query<{ name: string }>(`SELECT w.name FROM app.workspace w, auth."user" u WHERE w.id = $1 AND u.id = $2`, [who.workspaceId, who.userId])).rows[0]?.name;
  const unknown = (reply: FastifyReply) => page(reply, 404, "This link doesn't work", "<p>Copy the whole link from the email, or turn email off from your inbox in the app.</p>");

  app.register(async (scope) => {
    // A mail app posts a form, as form data or multipart (RFC 8058); the token in the address says everything, so the
    // body isn't read.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 4096 }, (_request, _body, done) => done(null, null));
    scope.get<Query>(UNSUBSCRIBE_PATH, query, async (request, reply) => {
      const name = await workspaceName(readUnsubscribeToken(secret, request.query.t));
      if (name === undefined) return unknown(reply);
      return page(reply, 200, "Stop these emails?", `<p>You'll get no more email about what you haven't read in ${escapeHtml(name)}. It will all still be in your inbox there.</p><form method="post"><button type="submit">Stop emails</button></form>`);
    });
    scope.post<Query>(UNSUBSCRIBE_PATH, query, async (request, reply) => {
      const who = readUnsubscribeToken(secret, request.query.t);
      const name = await workspaceName(who);
      if (who === null || name === undefined) return unknown(reply);
      await setEmail(pool, who.userId, who.workspaceId, false);
      return page(reply, 200, "Emails stopped", `<p>You'll get no more email about ${escapeHtml(name)}. To turn it on again, open your <a href="/inbox?w=${escapeHtml(encodeURIComponent(who.workspaceId))}">inbox</a>.</p>`);
    });
  });
}
