import { useState } from "react";
import type { MemberRow } from "../rows/queries.ts";
import type { Invite, Role } from "./api.ts";

/**
 * The members screen (M2 PR 11a), for owners and admins: who is in the workspace, their roles, removing them, and
 * invite links. Role changes and removals are written on the device and reach the server through the upload queue,
 * so they work offline; the server checks each one (`packages/access`, `roleChange`) and a refusal shows under
 * "Couldn't save". These controls only leave out what the server would refuse anyway: admins don't change owners, and
 * nobody changes or removes themselves here. Invite links need the network.
 */
export type MembersProps = {
  workspaceName: string;
  members: readonly MemberRow[];
  me: { id: string; role: Role };
  onSetRole: (id: string, role: Role) => void;
  onRemove: (id: string) => void;
  createInvite: (role: Role) => Promise<Invite>;
  /** Copies text to the clipboard; absent where the browser offers none. */
  copy?: (text: string) => Promise<void>;
};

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

export function Members({ workspaceName, members, me, onSetRole, onRemove, createInvite, copy }: MembersProps) {
  // The membership whose removal is being confirmed.
  const [removing, setRemoving] = useState<MemberRow | null>(null);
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
                <select aria-label={`Role of ${name}`} value={m.role} onChange={(e) => onSetRole(m.id, e.target.value as Role)}>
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
                <button type="button" className="link" aria-label={`Remove ${name}`} onClick={() => setRemoving(m)}>
                  Remove
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {removing === null ? null : (
        <div className="confirm" role="alertdialog" aria-label={`Remove ${personName(removing)}`}>
          <p>
            {personName(removing)} loses access to {workspaceName} and every page in it. Pages they made stay. Their Private pages are kept, unseen, for 30 days in case
            they're added again.
          </p>
          <button
            type="button"
            onClick={() => {
              onRemove(removing.id);
              setRemoving(null);
            }}
          >
            Remove
          </button>
          <button type="button" className="link" onClick={() => setRemoving(null)}>
            Cancel
          </button>
        </div>
      )}
      <h2>Invite someone</h2>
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
        <button type="button" onClick={() => void makeInvite()} disabled={inviting}>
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
    </section>
  );
}
