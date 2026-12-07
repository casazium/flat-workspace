import { ROLES, type Role } from "@workspace/access";
import type pg from "pg";
import { createInvite, ensureWorkspace, GUEST_INVITES_FROM, revokeInvite } from "../auth.ts";

/**
 * The operator's commands for invites:
 *   invite <workspace-id> <workspace name…> [--days N] [--uses N] [--role R]
 *       create the workspace if needed and print an invite link. With --role (owner, admin or member) it is an account
 *       invite (M2); without, M1's invite sign-in, until M2 PR 5b moves the web app to accounts. Only this command and
 *       existing owners can make someone an owner, so `--role owner` is how a workspace gets its first one.
 *   revoke <invite-id>                                                stop an invite from being used
 * The link carries the secret after `#`, so it never reaches a server log. Returns the process exit code.
 */
export const USAGE = "usage: admin invite <workspace-id> <workspace name…> [--days N] [--uses N] [--role owner|admin|member] | admin revoke <invite-id>";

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
    if (workspaceId === undefined || name.length === 0) {
      print(USAGE);
      return 2;
    }
    if (options.role === "guest") {
      print(GUEST_INVITES_FROM);
      return 2;
    }
    const workspaceName = await ensureWorkspace(pool, workspaceId, name.join(" "));
    const invite = await createInvite(pool, workspaceId, options);
    print(`workspace: ${workspaceId} (${workspaceName})`);
    print(`invite:    ${invite.id}, ${options.role === undefined ? "M1 sign-in" : `role ${options.role}`}, expires ${invite.expiresAt.toISOString()}${options.maxUses === undefined ? "" : `, ${options.maxUses} uses`}`);
    print(`link:      ${publicUrl}/invite#${invite.secret}`);
    return 0;
  }
  if (command === "revoke" && rest.length === 1) {
    const revoked = await revokeInvite(pool, rest[0]!);
    print(revoked ? `revoked ${rest[0]}` : `no active invite ${rest[0]}`);
    return revoked ? 0 : 1;
  }
  print(USAGE);
  return 2;
}
