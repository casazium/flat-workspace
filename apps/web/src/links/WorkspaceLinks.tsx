import type { WorkspaceLinkRow } from "../rows/queries.ts";

/**
 * The workspace's links (M2 PR 12d; docs/design/m2-sync.md, "Read-only links"), for owners and admins: the switch that
 * lets its pages be linked, and every link made, live or revoked, with its page, its maker (or "a former member"),
 * whether it opens and why not, and when it was last opened. Switching and revoking are written on the device and
 * checked by the server; a refusal shows under "Couldn't save".
 */
export type WorkspaceLinksProps = {
  workspaceName: string;
  links: readonly WorkspaceLinkRow[];
  enabled: boolean;
  onSwitch: (enabled: boolean) => void;
  onRevoke: (id: string) => void;
  openPage: (pageId: string) => void;
  /** The day a time falls on, as the screen shows it. */
  day?: (iso: string) => string;
};

const defaultDay = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export const makerName = (l: Pick<WorkspaceLinkRow, "name" | "role">): string => (l.role === null ? "a former member" : l.name.trim() === "" ? "Someone" : l.name);

/** Why a live link opens nothing, or null if it opens: what `packages/access`'s `linkAccess` checks, as the device knows it. */
export function whyClosed(l: WorkspaceLinkRow, enabled: boolean): string | null {
  if (!enabled) return "links are off";
  if (l.role === null) return "its maker left";
  if (l.role === "guest") return "its maker is a guest";
  if (l.title === null) return "its page is gone";
  return l.trashed ? "its page is in the trash" : null;
}

const pageName = (title: string | null) => (title === null ? "A page no longer here" : title.trim() === "" ? "Untitled" : title);

export function WorkspaceLinks({ workspaceName, links, enabled, onSwitch, onRevoke, openPage, day = defaultDay }: WorkspaceLinksProps) {
  const live = links.filter((l) => l.revokedAt === null);
  const revoked = links.filter((l) => l.revokedAt !== null);
  const title = (l: WorkspaceLinkRow) =>
    l.title === null ? (
      <span className="page">{pageName(null)}</span>
    ) : (
      <a
        href={`/p/${encodeURIComponent(l.pageId)}`}
        className="page"
        onClick={(e) => {
          e.preventDefault();
          openPage(l.pageId);
        }}
      >
        {pageName(l.title)}
      </a>
    );
  const made = (l: WorkspaceLinkRow) => `made by ${makerName(l)}${l.createdAt === null ? ", just now" : ` on ${day(l.createdAt)}`}`;

  return (
    <section className="workspace-links" aria-labelledby="links-heading">
      <h1 id="links-heading">Links in {workspaceName}</h1>
      <label className="switch">
        <input type="checkbox" checked={enabled} onChange={(e) => onSwitch(e.target.checked)} /> Let members share pages by link
      </label>
      <p className="hint">
        {enabled
          ? "Anyone with a page's link can read it and the pages inside it, without signing in. Turning this off stops every link working at once; turning it back on brings back those not revoked."
          : "No link to a page in this workspace opens, and nobody can make one. Links not revoked work again if this is turned back on."}
      </p>
      <h2>Live</h2>
      {live.length === 0 ? (
        <p className="empty">No live links.</p>
      ) : (
        <ul aria-label="Live links">
          {live.map((l) => {
            const closed = whyClosed(l, enabled);
            return (
              <li key={l.id}>
                <span className="name">
                  {title(l)}{" "}
                  <span className="hint">
                    {made(l)} · {l.lastViewedAt === null ? "not opened yet" : `last opened ${day(l.lastViewedAt)}`}
                    {closed === null ? null : ` · doesn't open: ${closed}`}
                  </span>
                </span>
                <button type="button" className="link" aria-label={`Revoke the link to ${pageName(l.title)} ${made(l)}`} onClick={() => onRevoke(l.id)}>
                  Revoke
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {revoked.length === 0 ? null : (
        <>
          <h2>Revoked</h2>
          <ul aria-label="Revoked links">
            {revoked.map((l) => (
              <li key={l.id}>
                <span className="name">
                  {title(l)}{" "}
                  <span className="hint">
                    {made(l)} · revoked {day(l.revokedAt as string)}
                    {l.lastViewedAt === null ? "" : ` · last opened ${day(l.lastViewedAt)}`}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
