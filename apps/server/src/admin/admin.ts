import { ROLES, type Role } from "@workspace/access";
import type pg from "pg";
import { createInvite, ensureWorkspace, revokeInvite } from "../invites.ts";
import { seedDemoDatabases } from "./demo-databases.ts";
import { legacyMembers, linkLegacy } from "./legacy.ts";

/**
 * The operator's commands for invites:
 *   invite <workspace-id> <workspace name…> --role R [--days N] [--uses N]
 *       create the workspace if needed and print an invite link giving role R (owner, admin, member or guest), redeemed
 *       by a signed-in account. Only this command and existing owners can make someone an owner, so `--role owner` is
 *       how a workspace gets its first one. M1's invites without a role are gone (M2 PR 13a).
 *   revoke <invite-id>                                                stop an invite from being used
 *   legacy <workspace-id>                                             list M1's members, with the account each is linked to
 *   link-legacy <legacy-id> <account id or email>                     show an account's name in mentions of an M1 member
 *       The account must be, or have been, in the M1 member's workspace. Linking again replaces the link.
 *   seed-database <workspace-id>                                      add the demo Projects and Tasks databases (M3)
 * The link carries the secret after `#`, so it never reaches a server log. Returns the process exit code.
 */
export const USAGE =
  "usage: admin invite <workspace-id> <workspace name…> --role owner|admin|member|guest [--days N] [--uses N] | admin revoke <invite-id> | admin legacy <workspace-id> | admin link-legacy <legacy-id> <account id or email> | admin seed-database <workspace-id>";

export async function runAdmin(argv: string[], pool: pg.Pool, publicUrl: string, print: (line: string) => void): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "invite") {
    const options: { days?: number; maxUses?: number; role?: Role } = {};
    const words: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i]!;
      if (word === "--role") {
        const value = rest[++i];
        if (value === undefined || !(ROLES as readonly string[]).includes(value)) {
          print(`--role needs one of ${ROLES.join(", ")}`);
          return 2;
        }
        options.role = value as Role;
      } else if (word === "--days" || word === "--uses") {
        const value = rest[++i];
        if (value === undefined || !/^[0-9]+$/.test(value)) {
          print(`${word} needs a whole number`);
          return 2;
        }
        if (word === "--days") options.days = Number(value);
        else options.maxUses = Number(value);
      } else words.push(word);
    }
    const [workspaceId, ...name] = words;
    const role = options.role;
    if (workspaceId === undefined || name.length === 0 || role === undefined) {
      print(USAGE);
      return 2;
    }
    const workspaceName = await ensureWorkspace(pool, workspaceId, name.join(" "));
    const invite = await createInvite(pool, workspaceId, { ...options, role });
    print(`workspace: ${workspaceId} (${workspaceName})`);
    print(`invite:    ${invite.id}, role ${role}, expires ${invite.expiresAt.toISOString()}${options.maxUses === undefined ? "" : `, ${options.maxUses} uses`}`);
    print(`link:      ${publicUrl}/invite#${invite.secret}`);
    return 0;
  }
  if (command === "revoke" && rest.length === 1) {
    const revoked = await revokeInvite(pool, rest[0]!);
    print(revoked ? `revoked ${rest[0]}` : `no active invite ${rest[0]}`);
    return revoked ? 0 : 1;
  }
  if (command === "legacy" && rest.length === 1) {
    const found = await legacyMembers(pool, rest[0]!);
    if (found.length === 0) print(`no M1 members in ${rest[0]}`);
    for (const m of found) print(`${m.id}  ${m.name}${m.accountId === null ? "" : `  -> ${m.accountName ?? "(no name)"} <${m.accountEmail}> (${m.accountId})`}`);
    return 0;
  }
  if (command === "link-legacy" && rest.length === 2) {
    const linked = await linkLegacy(pool, rest[0]!, rest[1]!);
    if (!linked.ok) {
      print(linked.reason);
      return 1;
    }
    const was = linked.previous === null || linked.previous === linked.accountId ? "" : ` (was ${linked.previous})`;
    print(`linked ${linked.id} (${linked.name}, ${linked.workspaceId}) to ${linked.accountName ?? "(no name)"} <${linked.accountEmail}> (${linked.accountId})${was}`);
    return 0;
  }
  if (command === "seed-database" && rest.length === 1) {
    try {
      const made = await seedDemoDatabases(pool, rest[0]!);
      print(`seeded the Projects (${made.projects}) and Tasks (${made.tasks}) databases in ${rest[0]}`);
      return 0;
    } catch (error) {
      if (!(error instanceof Error) || !/^(no workspace|workspace .* already has)/.test(error.message)) throw error;
      print(error.message);
      return 1;
    }
  }
  print(USAGE);
  return 2;
}
