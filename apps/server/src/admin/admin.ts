import type pg from "pg";
import { createInvite, ensureWorkspace, revokeInvite } from "../auth.ts";

/**
 * The operator's commands for M1's invite sign-in:
 *   invite <workspace-id> <workspace name…> [--days N] [--uses N]   create the workspace if needed, print an invite link
 *   revoke <invite-id>                                                stop an invite from being used
 * The link carries the secret after `#`, so it never reaches a server log. Returns the process exit code.
 */
export const USAGE = "usage: admin invite <workspace-id> <workspace name…> [--days N] [--uses N] | admin revoke <invite-id>";

export async function runAdmin(argv: string[], pool: pg.Pool, publicUrl: string, print: (line: string) => void): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "invite") {
    const options: { days?: number; maxUses?: number } = {};
    const words: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i]!;
      if (word === "--days" || word === "--uses") {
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
    const workspaceName = await ensureWorkspace(pool, workspaceId, name.join(" "));
    const invite = await createInvite(pool, workspaceId, options);
    print(`workspace: ${workspaceId} (${workspaceName})`);
    print(`invite:    ${invite.id}, expires ${invite.expiresAt.toISOString()}${options.maxUses === undefined ? "" : `, ${options.maxUses} uses`}`);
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
