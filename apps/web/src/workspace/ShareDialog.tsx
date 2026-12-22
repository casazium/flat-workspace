import { useState, type ReactNode } from "react";
import type { MemberRow, ShareRow } from "../rows/queries.ts";
import type { ShareLevel } from "../rows/writes.ts";
import { Dialog } from "./Dialog.tsx";
import { personName } from "./Members.tsx";

/**
 * The share dialog (M2 PR 11b): which guests a workspace page is shared with, at view or edit, and sharing it with
 * more of them. Everyone in the workspace from member up already sees and edits its pages, so only guests are
 * offered. Shares are written on the device and reach the server through the upload queue, so they work offline; the
 * server checks each one (`packages/access`, `setShare`) and a refusal shows under "Couldn't save". A share on a page
 * above reaches this one too, and the higher level wins, so those are shown but changed on the page they're on.
 */
export type ShareDialogProps = {
  pageTitle: string;
  workspaceName: string;
  /** The page's shares and its ancestors', nearest first (`rows.shares`). */
  shares: readonly ShareRow[];
  /** Everyone in the workspace; the guests among them can be added. */
  members: readonly MemberRow[];
  /** Whether this person may invite guests, to point them at the members screen. */
  manager: boolean;
  onSet: (userId: string, level: ShareLevel) => void;
  onRemove: (userId: string) => void;
  onClose: () => void;
  /** The page's links (M2 PR 12c), shown after its guests. */
  links?: ReactNode;
};

const LEVEL_NAMES: Record<ShareLevel, string> = { view: "Can view", comment: "Can comment", edit: "Can edit" };
const LEVELS: readonly ShareLevel[] = ["view", "comment", "edit"];
const shown = (title: string) => `“${title.trim() === "" ? "Untitled" : title}”`;

/** A note for a share that no longer does anything: the person isn't a guest any more. */
function standing(s: ShareRow): string | null {
  if (s.role === null) return "not in the workspace";
  return s.role === "guest" ? null : "sees every page already";
}

export function ShareDialog({ pageTitle, workspaceName, shares, members, manager, onSet, onRemove, onClose, links }: ShareDialogProps) {
  const direct = shares.filter((s) => s.depth === 0);
  const above = shares.filter((s) => s.depth > 0);
  const addable = members.filter((m) => m.role === "guest" && !direct.some((s) => s.userId === m.userId));
  const [chosen, setChosen] = useState<string>("");
  const [level, setLevel] = useState<ShareLevel>("view");
  // The chosen guest may have been shared with, or left, since they were chosen.
  const adding = addable.find((m) => m.userId === chosen) ?? addable[0];

  return (
    <Dialog className="share-dialog" labelledBy="share-heading" onClose={onClose}>
      <h2 id="share-heading">Share {shown(pageTitle)}</h2>
      <p className="hint">Everyone in {workspaceName} except guests already sees and edits this page. Guests see only the pages shared with them, and the pages inside those.</p>
      {direct.length === 0 ? (
        <p className="empty">Not shared with any guests.</p>
      ) : (
        <ul aria-label="Shared with">
          {direct.map((s) => {
            const name = personName(s);
            const note = standing(s);
            return (
              <li key={s.id}>
                <span className="name">{name}</span>
                {note === null ? null : <span className="hint"> ({note})</span>}
                <select aria-label={`Access for ${name}`} value={s.level} onChange={(e) => onSet(s.userId, e.target.value as ShareLevel)}>
                  {LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {LEVEL_NAMES[l]}
                    </option>
                  ))}
                </select>
                <button type="button" className="link" aria-label={`Stop sharing with ${name}`} onClick={() => onRemove(s.userId)}>
                  Stop sharing
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {above.length === 0 ? null : (
        <>
          <h3>From pages above</h3>
          <ul aria-label="Shared through pages above">
            {above.map((s) => (
              <li key={s.id}>
                <span className="name">{personName(s)}</span> <span className="level">{LEVEL_NAMES[s.level].toLowerCase()}</span>, through {shown(s.fromTitle)}
              </li>
            ))}
          </ul>
        </>
      )}
      {adding === undefined ? (
        <p className="hint">
          {members.some((m) => m.role === "guest")
            ? "Every guest in the workspace is already on this list."
            : manager
              ? "There are no guests in this workspace yet. Invite one from Members."
              : "There are no guests in this workspace yet. An owner or admin can invite one."}
        </p>
      ) : (
        <div className="share-add">
          <label>
            Guest{" "}
            <select aria-label="Guest" value={adding.userId} onChange={(e) => setChosen(e.target.value)}>
              {addable.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {personName(m)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Access{" "}
            <select aria-label="Access" value={level} onChange={(e) => setLevel(e.target.value as ShareLevel)}>
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {LEVEL_NAMES[l]}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="primary" onClick={() => onSet(adding.userId, level)}>
            Share
          </button>
        </div>
      )}
      {links}
      <button type="button" className="link" onClick={onClose}>
        Done
      </button>
    </Dialog>
  );
}
