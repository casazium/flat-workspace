import type { MemberRow, ShareRow } from "../rows/queries.ts";
import { useEffect, useState } from "react";

/**
 * Who a page reaches, for warning an author who mentions someone it doesn't (M5 PR 2; the plan's answer 7): the server
 * tells nobody about a page they can't see, so the author would never know. Worked out from the device's rows; the
 * server decides. A guest isn't sent who else a page is shared with, so they get no warning.
 */
export type Audience = {
  me: string;
  members: readonly MemberRow[];
  /** The page is in the reader's Private section. */
  private: boolean;
  /** The page is a database's row, whose comments guests don't get (decision 0065). */
  row: boolean;
  /** The page's shares and its ancestors', once read; null for a guest, or until then. */
  shares: readonly Pick<ShareRow, "userId">[] | null;
};

/** Why someone mentioned won't be told; null if they will, or if this device can't say. */
export function whyNotTold(audience: Audience, userId: string, inComment: boolean): "page" | "comments" | "gone" | null {
  if (userId === audience.me || audience.shares === null) return null;
  if (audience.private) return "page";
  const member = audience.members.find((m) => m.userId === userId);
  if (member === undefined) return "gone";
  if (member.role !== "guest") return null;
  if (!audience.shares.some((s) => s.userId === userId)) return "page";
  return inComment && audience.row ? "comments" : null;
}

export type ShareSource = { shares: (pageId: string) => Promise<ShareRow[]>; onChange: (listener: () => void) => () => void };

/** Who the page is shared with, kept current; null until read, and always for a guest. */
export function useShares(source: ShareSource | null, pageId: string): ShareRow[] | null {
  const [shares, setShares] = useState<ShareRow[] | null>(null);
  useEffect(() => {
    setShares(null);
    if (source === null) return;
    let live = true;
    const read = () =>
      void source.shares(pageId).then(
        (found) => {
          if (live) setShares(found);
        },
        () => {},
      );
    read();
    const stop = source.onChange(read);
    return () => {
      live = false;
      stop();
    };
  }, [source, pageId]);
  return shares;
}

export type Mentioned = { userId: string; inComment: boolean };
const REASON = {
  page: "can't see this page, so they aren't told you mentioned them.",
  comments: "can't see comments on a database's rows, so they aren't told you mentioned them.",
  gone: "isn't in the workspace any more, so they aren't told you mentioned them.",
} as const;

/** Names the people just mentioned who won't hear of it, with Share where the reader can share the page. */
export function CantSee({ mentioned, audience, nameOf, onShare, onDismiss }: { mentioned: readonly Mentioned[]; audience: Audience; nameOf: (userId: string) => string | undefined; onShare?: () => void; onDismiss: () => void }) {
  const missed = mentioned.flatMap((m) => {
    const why = whyNotTold(audience, m.userId, m.inComment);
    return why === null ? [] : [{ ...m, why }];
  });
  if (missed.length === 0) return null;
  const shareable = onShare !== undefined && missed.some((m) => m.why === "page");
  return (
    <div className="cant-see" role="status" aria-label="People who aren't told">
      {missed.map((m) => (
        <p key={`${m.userId}:${m.why}`}>
          <strong>{nameOf(m.userId) ?? "Someone you mentioned"}</strong> {REASON[m.why]}
        </p>
      ))}
      {shareable ? <p>Share it with them, then mention them again.</p> : null}
      {shareable ? (
        <button type="button" onClick={onShare}>
          Share
        </button>
      ) : null}
      <button type="button" className="link" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
