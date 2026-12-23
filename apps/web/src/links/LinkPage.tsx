import { tabTitle } from "../tabTitle.ts";
import { useEffect, useMemo, useState } from "react";
import { linkAttachments } from "../attachments/source.ts";
import type { Connect } from "../workspace/connection.ts";
import { PageEditor, type EditorState } from "../workspace/PageEditor.tsx";
import { LinkGone, linkTokens, type LinkTokens, type OpenedLink, type OpenLink } from "./session.ts";

/**
 * The public page of a read-only link (M2 PR 12c; docs/design/m2-sync.md, "Read-only links"): the page, live and
 * view only, for anyone holding the link, with no account. It reads nothing on the device and writes nothing there:
 * no PowerSync, no IndexedDB copy and no cookie. Pages mentioned in it open here too when they are under the linked
 * page; apps/sync refuses any other.
 */
export type LinkServices = {
  open: OpenLink;
  /** A page-body connection that takes its sync tokens from `tokens`; `destroy` closes its socket. */
  connector: (tokens: LinkTokens) => { connect: Connect; destroy: () => void };
};

export type LinkPageProps = LinkServices & { token: string; setTitle?: (title: string) => void };

/** What the page says in each state, worded for someone without an account. */
export const LINK_LABELS: Partial<Record<EditorState, string>> = {
  "view-only": "View only. Anyone with this link can read this page.",
  "no-access": "This link doesn't open this page.",
  blocked: "Too many people have this page open now. Reload the page in a minute.",
  "signed-out": "This link has stopped working. Reload the page to try again.",
};

export const GONE_TEXT = "This link doesn't work. It may have been turned off, or the page removed. Ask whoever sent it for a new one.";
export const UNAVAILABLE_TEXT = "Can't reach the server to open this link.";

type Load = { state: "loading" } | { state: "gone" } | { state: "unavailable" } | { state: "open"; opened: OpenedLink };

const titled = (title: string) => (title.trim() === "" ? "Untitled" : title);

export function LinkPage({ token, open, connector, setTitle = (t) => void (document.title = tabTitle(t)) }: LinkPageProps) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  // A page under the linked one, opened from a mention in it; null for the linked page itself.
  const [below, setBelow] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setLoad({ state: "loading" });
    open(token).then(
      (opened) => live && setLoad({ state: "open", opened }),
      (error: unknown) => live && setLoad({ state: error instanceof LinkGone ? "gone" : "unavailable" }),
    );
    return () => {
      live = false;
    };
  }, [token, open, attempt]);

  const opened = load.state === "open" ? load.opened : null;
  // The link's sync tokens, starting with its first: one source for its pages and its files, so a refusal either
  // hears of makes the next of both come from the server (M7 PR 6f).
  const tokens = useMemo(() => (opened === null ? null : linkTokens(token, open, opened)), [opened, token, open]);
  // One socket for the link's pages, made once the link has opened.
  const socket = useMemo(() => (tokens === null ? null : connector(tokens)), [tokens, connector]);
  useEffect(() => () => socket?.destroy(), [socket]);
  // Files on the link's pages, fetched with its token (M4 PR 1); their blob URLs are released when the link closes.
  const files = useMemo(() => (tokens === null ? null : linkAttachments(tokens)), [tokens]);
  useEffect(() => () => files?.dispose(), [files]);
  useEffect(() => {
    if (opened !== null) setTitle(titled(opened.title));
    // Turned off while open: nothing of the page is left in the tab (decision 0131).
    else if (load.state === "gone") setTitle("Link not available");
  }, [opened, load.state, setTitle]);

  if (load.state === "loading") {
    return (
      <main className="page link-page">
        <p role="status">Opening the link…</p>
      </main>
    );
  }
  if (load.state === "gone" || opened === null || socket === null) {
    return (
      <main className="page link-page">
        <h1>Link not available</h1>
        {load.state === "unavailable" ? (
          <>
            <p role="alert">{UNAVAILABLE_TEXT}</p>
            <button type="button" onClick={() => setAttempt((a) => a + 1)}>
              Try again
            </button>
          </>
        ) : (
          <p role="alert">{GONE_TEXT}</p>
        )}
      </main>
    );
  }
  return (
    <main className="page link-page">
      <header>
        <h1>{titled(opened.title)}</h1>
        {below === null ? null : (
          <button type="button" className="link" onClick={() => setBelow(null)}>
            Back to {titled(opened.title)}
          </button>
        )}
      </header>
      <PageEditor
        pageId={below ?? opened.pageId}
        connect={socket.connect}
        labels={LINK_LABELS}
        {...(files === null ? {} : { attachments: files })}
        openPage={(id) => setBelow(id === opened.pageId ? null : id)}
        // The linked page itself is gone, so the link is: say so plainly. A page under it just shows "doesn't open".
        onNoAccess={() => {
          if (below === null) setLoad({ state: "gone" });
        }}
      />
    </main>
  );
}
