import { useState } from "react";
import type { MemberRow, WorkspaceLinkRow } from "../rows/queries.ts";
import type { Invite, Role } from "./api.ts";

/**
 * The members screen (M2 PR 11a), for owners and admins: who is in the workspace, their roles, removing them, and
 * invite links. Role changes and removals are written on the device and reach the server through the upload queue,
 * so they work offline; the server checks each one (`packages/access`, `roleChange`) and a refusal shows under
 * "Couldn't save". These controls only leave out what the server would refuse anyway: admins don't change owners, and
 * nobody changes or removes themselves here. Invite links need the network.
 *
 * Removing someone, or making them a guest, revokes their read-only links (M2 PR 12d), so the confirmation lists
 * their live links and lets an owner or admin keep some working; each kept link passes to them.
 */
export type MembersProps = {
  workspaceName: string;
  members: readonly MemberRow[];
  me: { id: string; role: Role };
  onSetRole: (id: string, role: Role, keepLinks: readonly string[]) => void;
  onRemove: (id: string, keepLinks: readonly string[]) => void;
  /** The workspace's links, for the live ones a removal or a change to guest would revoke. */
  links?: readonly WorkspaceLinkRow[];
  createInvite: (role: Role) => Promise<Invite>;
  /** Copies text to the clipboard; absent where the browser offers none. */
  copy?: (text: string) => Promise<void>;
  /** The plan's name and member cap (M7 PR 1), for the seats left; absent until it's known, and offline. */
  seats?: { plan: string; cap: number | null };
  /**
   * Whether the members or the seats left are still on their way. Inviting waits for them, since either arriving would
   * move its button, and a press that began on it would end elsewhere and do nothing.
   */
  waiting?: boolean;
};

/** How many members may still join, counted from the members here; null without a cap. Guests take no seat. */
export const seatsLeft = (members: readonly Pick<MemberRow, "role">[], cap: number | null): number | null =>
  cap === null ? null : Math.max(0, cap - members.filter((m) => m.role !== "guest").length);

const ROLE_NAMES: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member", guest: "Guest" };
const ALL: readonly Role[] = ["owner", "admin", "member", "guest"];

/** The roles `actor` may give: only owners make owners. */
export const rolesFor = (actor: Role): Role[] => ALL.filter((r) => r !== "owner" || actor === "owner");

/** Whether `actor` may change or remove `target` from this screen. */
export function canManage(actor: { id: string; role: Role }, target: Pick<MemberRow, "userId" | "role">): boolean {
  if (actor.role !== "owner" && actor.role !== "admin") return false;
  if (target.userId === actor.id) return false;
  return target.role !== "owner" || actor.role === "owner";
}

export const personName = (m: Pick<MemberRow, "name">): string => (m.name.trim() === "" ? "Someone" : m.name);

/** The page a link is to, as the confirmation names it. */
const linkedPage = (l: WorkspaceLinkRow) => (l.title === null ? "a page no longer here" : `“${l.title.trim() === "" ? "Untitled" : l.title}”`);

export function Members({ workspaceName, members, me, onSetRole, onRemove, createInvite, copy, links = [], seats, waiting = false }: MembersProps) {
  // The change being confirmed: a removal (role null), or a change to guest of someone with live links.
  const [pending, setPending] = useState<{ member: MemberRow; role: Role | null } | null>(null);
  // The links of theirs kept working, by id.
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const liveLinksOf = (userId: string) => links.filter((l) => l.createdBy === userId && l.revokedAt === null);
  const confirm = (member: MemberRow, role: Role | null) => {
    setKeep(new Set());
    setPending({ member, role });
  };
  const [inviteRole, setInviteRole] = useState<Role>("member");
  const [invite, setInvite] = useState<Invite | null>(null);
  const [inviting, setInviting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const makeInvite = async () => {
    setProblem(null);
    setCopied(false);
    setInviting(true);
    try {
      setInvite(await createInvite(inviteRole));
    } catch (e) {
      setInvite(null);
      const status = (e as { status?: number }).status;
      setProblem(status === 0 ? "Making an invite link needs a connection. Try again once you're online." : `Couldn't make an invite link: ${(e as Error).message}`);
    } finally {
      setInviting(false);
    }
  };
  const copyLink = async (write: (text: string) => Promise<void>, link: string) => {
    try {
      await write(link);
      setCopied(true);
    } catch {
      setProblem("Couldn't copy the link. Select it and copy it yourself.");
    }
  };

  return (
    <section className="members" aria-labelledby="members-heading">
      <h1 id="members-heading">Members of {workspaceName}</h1>
      <ul aria-label="Members">
        {members.map((m) => {
          const name = personName(m);
          const manage = canManage(me, m);
          return (
            <li key={m.id}>
              <span className="name">
                {name}
                {m.userId === me.id ? <span className="you"> (you)</span> : null}
              </span>
              {manage ? (
                <select
                  aria-label={`Role of ${name}`}
                  value={m.role}
                  onChange={(e) => {
                    const role = e.target.value as Role;
                    // A guest can't keep links: the change waits for a choice of which to keep.
                    if (role === "guest" && m.role !== "guest" && liveLinksOf(m.userId).length > 0) confirm(m, role);
                    else onSetRole(m.id, role, []);
                  }}
                >
                  {rolesFor(me.role).map((r) => (
                    <option key={r} value={r}>
                      {ROLE_NAMES[r]}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="role">{ROLE_NAMES[m.role]}</span>
              )}
              {manage ? (
                <button type="button" className="link" aria-label={`Remove ${name}`} onClick={() => confirm(m, null)}>
                  Remove
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {pending === null ? null : (
        <Confirm
          workspaceName={workspaceName}
          member={pending.member}
          role={pending.role}
          links={liveLinksOf(pending.member.userId)}
          keep={keep}
          onToggle={(id, kept) => {
            const next = new Set(keep);
            if (kept) next.add(id);
            else next.delete(id);
            setKeep(next);
          }}
          onConfirm={() => {
            // Only links still theirs and live are kept: one revoked meanwhile is left out.
            const kept = liveLinksOf(pending.member.userId)
              .map((l) => l.id)
              .filter((id) => keep.has(id));
            if (pending.role === null) onRemove(pending.member.id, kept);
            else onSetRole(pending.member.id, pending.role, kept);
            setPending(null);
          }}
          onCancel={() => setPending(null)}
        />
      )}
      {waiting ? null : (
        <>
          <h2>Invite someone</h2>
          {/* Once a plan with a cap is known, one live element for both texts, so taking the last seat is announced. Nothing before the members arrive: one's own row is always among them. */}
          {seats === undefined || seats.cap === null ? null : (
            <p className="hint" role="status">
              {members.length === 0
                ? null
                : seatsLeft(members, seats.cap) === 0
                  ? `${seats.plan} has no member seats left, so someone who takes a link as a member, admin or owner can't join until a seat is free. Guests take no seat.`
                  : `${seats.plan}: ${seatsLeft(members, seats.cap)} member ${seatsLeft(members, seats.cap) === 1 ? "seat" : "seats"} left. Guests take no seat.`}
            </p>
          )}
          <div className="invite">
            <label>
              Invite as{" "}
              <select
                value={inviteRole}
                onChange={(e) => {
                  setInviteRole(e.target.value as Role);
                  setInvite(null);
                }}
              >
                {rolesFor(me.role).map((r) => (
                  <option key={r} value={r}>
                    {ROLE_NAMES[r]}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="primary" onClick={() => void makeInvite()} disabled={inviting}>
              Make an invite link
            </button>
          </div>
          {invite === null ? null : (
            <div className="invite-link">
              <input readOnly aria-label="Invite link" value={invite.link} onFocus={(e) => e.target.select()} />
              {copy === undefined ? null : (
                <button type="button" onClick={() => void copyLink(copy, invite.link)}>
                  {copied ? "Copied" : "Copy"}
                </button>
              )}
              <p className="hint">
                Lets one person join as {ROLE_NAMES[invite.invite.role].toLowerCase()}, until {new Date(invite.invite.expiresAt).toLocaleDateString(undefined, { dateStyle: "medium" })}.
                Send it to them only.
              </p>
            </div>
          )}
          {problem === null ? null : (
            <p className="problem" role="alert">
              {problem}
            </p>
          )}
        </>
      )}
    </section>
  );
}

type ConfirmProps = {
  workspaceName: string;
  member: MemberRow;
  /** Null for a removal; otherwise the role they are being given, guest. */
  role: Role | null;
  links: readonly WorkspaceLinkRow[];
  keep: ReadonlySet<string>;
  onToggle: (id: string, kept: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
};

/** Confirms a removal or a change to guest, with the person's live links to keep or let go. */
function Confirm({ workspaceName, member, role, links, keep, onToggle, onConfirm, onCancel }: ConfirmProps) {
  const name = personName(member);
  const action = role === null ? `Remove ${name}` : `Make ${name} a guest`;
  return (
    <div className="confirm" role="alertdialog" aria-label={action}>
      <p>
        {role === null
          ? `${name} loses access to ${workspaceName} and every page in it. Pages they made stay. Their Private pages are kept, unseen, for 30 days in case they're added again.`
          : `${name} sees only the pages shared with them from now on, and can no longer make links.`}
      </p>
      {links.length === 0 ? null : (
        <fieldset className="keep-links">
          <legend>
            {links.length === 1 ? "Their link stops working" : `Their ${links.length} links stop working`} unless you keep {links.length === 1 ? "it" : "them"}. A kept link
            keeps working, with you as its maker.
          </legend>
          {links.map((l) => (
            <label key={l.id}>
              <input type="checkbox" checked={keep.has(l.id)} onChange={(e) => onToggle(l.id, e.target.checked)} /> Keep the link to {linkedPage(l)}
            </label>
          ))}
        </fieldset>
      )}
      <button type="button" className="danger" onClick={onConfirm}>
        {role === null ? "Remove" : "Make guest"}
      </button>
      <button type="button" className="link" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}
