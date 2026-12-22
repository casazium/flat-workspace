import { useState } from "react";
import type { Section } from "../rows/writes.ts";
import { Dialog } from "./Dialog.tsx";
import type { Page } from "./api.ts";
import { pageTitle, pageTree, type PageNode } from "./tree.ts";

/**
 * The move dialog (M2 PR 11c): where a page goes, with everything under it. It can go to the top of the workspace or
 * of the reader's Private section, or inside any page there except itself and the pages under it. The move is written
 * on the device and reaches the server through the upload queue; the server checks it (`packages/access`,
 * `movePage`) and a refusal shows under "Couldn't save" with the server's reason.
 *
 * Into Private, only what the server would refuse anyway is closed here: a page someone else made, or with a page
 * made by someone else under it. Shares don't close it: the move stops them first, and the dialog says so.
 *
 * A guest (M2 PR 11d) has no top level and no Private section: their page can go only inside a page they can edit, so
 * `editable` lists those, and the others show, closed, as "view only" to keep the tree readable.
 */
export type MoveDialogProps = {
  page: Page;
  /** The section the page is in now. */
  section: Section;
  /** The workspace's pages and the reader's Private pages, as the sidebar shows them. */
  pages: readonly Page[];
  privatePages: readonly Page[];
  /** The page and every page under it: none of them is somewhere it can go. */
  below: ReadonlySet<string>;
  /** Why it can't go into Private; null when it can. */
  notPrivate: string | null;
  /** How many shares the page and the pages under it have. */
  shares: number;
  onMove: (parentId: string | null, section: Section) => void;
  onClose: () => void;
  /** For a guest: the pages they can edit, the only places their page can go. */
  editable?: ReadonlySet<string>;
};

/** Option text collapses spaces, so pages are indented with no-break spaces. A place in a select: the section, then the parent's id, or nothing for the top. */
const placeOf = (section: Section, parentId: string | null) => `${section}:${parentId ?? ""}`;
function readPlace(value: string): { section: Section; parentId: string | null } {
  const at = value.indexOf(":");
  return { section: value.slice(0, at) === "private" ? "private" : "workspace", parentId: value.slice(at + 1) === "" ? null : value.slice(at + 1) };
}

type Place = { value: string; label: string; disabled: boolean; viewOnly?: boolean };

export function MoveDialog({ page, section, pages, privatePages, below, notPrivate, shares, onMove, onClose, editable }: MoveDialogProps) {
  const here = placeOf(section, page.parentId);
  const closed = (to: Section) => to === "private" && section === "workspace" && notPrivate !== null;
  const places = (to: Section, list: readonly Page[]): Place[] => {
    const out: Place[] = editable === undefined ? [{ value: placeOf(to, null), label: to === "private" ? "Top of Private" : "Top of the workspace", disabled: false }] : [];
    const walk = (nodes: PageNode[], depth: number) => {
      for (const { page: p, children } of nodes) {
        if (below.has(p.id)) continue;
        const viewOnly = editable !== undefined && !editable.has(p.id);
        out.push({ value: placeOf(to, p.id), label: `${"\u00a0\u00a0\u00a0".repeat(depth + (editable === undefined ? 1 : 0))}${pageTitle(p)}`, disabled: false, viewOnly });
        walk(children, depth + 1);
      }
    };
    walk(pageTree(list), 0);
    return out.map((o) => ({ ...o, disabled: o.value === here || closed(to) || o.viewOnly === true }));
  };
  const workspace = places("workspace", pages);
  const mine = editable === undefined ? places("private", privatePages) : [];
  const open = [...workspace, ...mine].filter((o) => !o.disabled);
  const [chosen, setChosen] = useState<string | null>(null);
  // The choice may have closed since (the pages changed); the first open place stands in.
  const target = open.find((o) => o.value === chosen) ?? open[0];
  const to = target === undefined ? null : readPlace(target.value);
  const unsharing = to !== null && to.section === "private" && section === "workspace" && shares > 0;

  return (
    <Dialog className="move-dialog" labelledBy="move-heading" onClose={onClose}>
      <h2 id="move-heading">Move “{pageTitle(page)}”</h2>
      <p className="hint">The pages inside it move with it.</p>
      {to === null ? (
        <p className="empty">There's nowhere else for this page to go.</p>
      ) : (
        <label>
          Move to{" "}
          <select aria-label="Move to" value={target!.value} onChange={(e) => setChosen(e.target.value)}>
            {(
              [
                ["Workspace", workspace],
                ["Private", mine],
              ] as const
            )
              .filter(([, list]) => list.length > 0)
              .map(([group, list]) => (
                <optgroup key={group} label={group}>
                  {list.map((o) => (
                    <option key={o.value} value={o.value} disabled={o.disabled}>
                      {o.label}
                      {o.value === here ? " (here now)" : o.viewOnly === true ? " (view only)" : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
          </select>
        </label>
      )}
      {section === "workspace" && notPrivate !== null ? <p className="hint">It can't go into Private: {notPrivate}</p> : null}
      {to !== null && to.section === "private" && section === "workspace" ? <p className="hint">In Private, only you will see it. Owners and admins won't either.</p> : null}
      {unsharing ? (
        <p className="warn" role="note">
          It's shared with guests {shares === 1 ? "once" : `${shares} times`}, here or on pages inside it. Moving it into Private stops sharing it.
        </p>
      ) : null}
      {to !== null && to.section === "workspace" && section === "private" ? <p className="hint">In the workspace, everyone in it except guests will see it.</p> : null}
      <div className="actions">
        {to === null ? null : (
          <button type="button" className="primary" onClick={() => onMove(to.parentId, to.section)}>
            {unsharing ? "Stop sharing and move" : "Move"}
          </button>
        )}
        <button type="button" className="link" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}
