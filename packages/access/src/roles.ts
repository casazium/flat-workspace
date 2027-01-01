import type { Member, Role } from "./types.ts";
import { OK, reject, type Verdict } from "./verdict.ts";

/**
 * The role table (docs/design/m2-sync.md, "Who can see what"), as capabilities. Reading pages isn't here:
 * owners, admins and members read every workspace page, and guests read what is shared with them (pages.ts).
 */
export type Capability =
  /** Edit any workspace page, without a share. */
  | "editWorkspacePages"
  /** Create a page with no parent in the workspace. */
  | "createTopLevel"
  /** Have a Private section, and move into it workspace pages they created that nothing else depends on (changes.ts). */
  | "privateSection"
  /** Share pages with people. */
  | "share"
  /** Make a read-only link to a page they can edit. */
  | "createLink"
  /** Invite people, and change or remove anyone who isn't an owner. */
  | "manageMembers"
  /** Make someone an owner, or change or remove an owner. */
  | "manageOwners"
  /** Delete workspace pages from the trash for good. */
  | "deleteFromTrash"
  /** Turn read-only links off or on for the workspace, and revoke anyone's link. */
  | "switchLinks"
  /** Change the workspace's name. */
  | "renameWorkspace"
  /** Connect the workspace to a Slack team, or disconnect it. */
  | "connectSlack"
  /** Use AI in the workspace: not guests, in M6 (docs/design/m6-ai-mcp.md, question 13). */
  | "useAi"
  /** Switch AI and MCP, choose where AI runs and its model, set caps, and see the workspace's usage. */
  | "manageAi"
  /** Make API tokens for themselves, for the MCP server: not guests, in M6 (question 13). */
  | "makeTokens"
  /** See and revoke everyone's API tokens in the workspace. */
  | "manageTokens"
  | "deleteWorkspace";

const MEMBER: readonly Capability[] = ["editWorkspacePages", "createTopLevel", "privateSection", "share", "createLink", "useAi", "makeTokens"];
const ADMIN: readonly Capability[] = [...MEMBER, "manageMembers", "deleteFromTrash", "switchLinks", "renameWorkspace", "connectSlack", "manageAi", "manageTokens"];
const OWNER: readonly Capability[] = [...ADMIN, "manageOwners", "deleteWorkspace"];

export const ROLE_TABLE: Readonly<Record<Role, ReadonlySet<Capability>>> = {
  owner: new Set(OWNER),
  admin: new Set(ADMIN),
  member: new Set(MEMBER),
  guest: new Set(),
};

export const ROLES: readonly Role[] = ["owner", "admin", "member", "guest"];

/** A user may be in at most this many workspaces: up to two sync parameter results each, of PowerSync's 2,500 (decision 0201). */
export const MAX_WORKSPACES_PER_USER = 500;

/** May someone with this role (or none) do this? */
export const may = (role: Role | undefined, capability: Capability): boolean => role !== undefined && ROLE_TABLE[role].has(capability);

/** May someone with role `actor` create an invite that grants `invited`? */
export const canInvite = (actor: Role | undefined, invited: Role): boolean => may(actor, "manageMembers") && (invited !== "owner" || may(actor, "manageOwners"));

const current = (members: readonly Member[], userId: string): Role | undefined => members.find((m) => m.userId === userId && !m.removed)?.role;

/**
 * May `actorId` set `targetId`'s role to `next` (null removes them)? `members` are one workspace's rows.
 * Anyone may leave. Only owners touch owners. A workspace that has an owner always keeps one; workspaces
 * carried over from M1 have none until the operator's owner invite is redeemed, and that isn't refused here.
 */
export function roleChange(members: readonly Member[], actorId: string, targetId: string, next: Role | null): Verdict {
  const actor = current(members, actorId);
  const target = current(members, targetId);
  if (actor === undefined) return reject("not_found", "workspace not found");
  if (target === undefined && next === null) return reject("not_found", "not a member of this workspace");
  if (target === next) return OK;
  const leaving = actorId === targetId && next === null;
  if (!leaving) {
    if (!may(actor, "manageMembers")) return reject("forbidden", "only owners and admins change members");
    if ((target === "owner" || next === "owner") && !may(actor, "manageOwners")) return reject("forbidden", "only owners change owners");
  }
  const owners = members.filter((m) => m.role === "owner" && !m.removed).length;
  const after = owners - (target === "owner" ? 1 : 0) + (next === "owner" ? 1 : 0);
  if (owners > 0 && after === 0) return reject("last_owner", "a workspace must keep an owner");
  return OK;
}

/**
 * The members `viewerId` sees in one workspace's member list, mentions and presence. Guests see owners,
 * admins, members and themselves, never other guests; everyone else sees everyone. Removed members are
 * nobody's business.
 */
export function visibleMembers(members: readonly Member[], viewerId: string): Member[] {
  const viewer = current(members, viewerId);
  if (viewer === undefined) return [];
  return members.filter((m) => !m.removed && (viewer !== "guest" || m.role !== "guest" || m.userId === viewerId));
}
