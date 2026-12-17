/**
 * The public page's link to the servers (M2 PR 12c): no session cookie, no PowerSync, no IndexedDB. The link's token
 * is posted to apps/server, which answers with a short-lived sync token naming the link (decision 0034); apps/sync
 * opens the page with it, read-only.
 */

/** What opening a link gives: a sync token and the page it opens. */
export type OpenedLink = { syncToken: string; pageId: string; title: string; expiresAt: string };

/** The link doesn't open: unknown, revoked, switched off, or its page gone. The server doesn't say which. */
export class LinkGone extends Error {
  override name = "LinkGone";
}
/** The server couldn't be asked, or answered something else: worth trying again. `status` is 0 for no answer. */
export class LinkUnavailable extends Error {
  override name = "LinkUnavailable";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type OpenLink = (token: string) => Promise<OpenedLink>;

const isOpened = (v: unknown): v is OpenedLink => {
  const o = v as Partial<OpenedLink> | null;
  return typeof o?.syncToken === "string" && typeof o.pageId === "string" && typeof o.title === "string" && typeof o.expiresAt === "string";
};

/** `POST /api/links/open`, with the token in the body and no cookies sent. */
export function linkOpener(fetcher: typeof fetch = (...args) => fetch(...args), base = ""): OpenLink {
  return async (token) => {
    let response: Response;
    try {
      response = await fetcher(`${base}/api/links/open`, { method: "POST", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
    } catch {
      throw new LinkUnavailable(0, "can't reach the server");
    }
    if (response.status === 404) throw new LinkGone("link not found");
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok || !isOpened(data)) throw new LinkUnavailable(response.status, `the server answered ${response.status}`);
    return data;
  };
}

/** A sync token is used again until this long before it lapses, so a resync doesn't ask the server each time. */
export const RENEW_BEFORE_MS = 60_000;

/** A source of a link's sync tokens; `refused` says the last one given was refused, so the next comes from the server. */
export type LinkTokens = (() => Promise<string>) & { refused: () => void };

/**
 * Sync tokens for apps/sync, from `first` until it nears its expiry or is refused, then from the server again. A
 * token can be refused before it lapses, as when the keys change at a deploy (M7 PR 6f): `refused` says so. Callers
 * waiting at once share one request, since the server limits how often a link is opened. A link that has stopped
 * working gives an empty token, which apps/sync refuses, so the page stops rather than retrying for ever; the held
 * token stays stale after a failed request, so the next call asks again.
 */
export function linkTokens(token: string, open: OpenLink, first: OpenedLink | null, now: () => number = Date.now): LinkTokens {
  let held = first;
  let stale = false;
  let asking: Promise<OpenedLink> | null = null;
  const next = async () => {
    // An expiry that doesn't read as a time counts as lapsed.
    if (held === null || stale || !(Date.parse(held.expiresAt) - now() > RENEW_BEFORE_MS)) {
      asking ??= open(token).finally(() => {
        asking = null;
      });
      try {
        held = await asking;
        stale = false;
      } catch {
        return "";
      }
    }
    return held.syncToken;
  };
  return Object.assign(next, {
    refused: () => {
      stale = true;
    },
  });
}
