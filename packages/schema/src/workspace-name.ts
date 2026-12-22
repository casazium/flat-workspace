/** The longest workspace name, in UTF-16 units; the database's own limit is the same number of characters. */
export const MAX_WORKSPACE_NAME = 200;

/**
 * A workspace's name as it's stored, or null when `value` can't be one. Accents are composed (NFC) and each run of
 * spaces or line breaks becomes one space, so the name someone sees is the one they'd type: deleting a workspace asks
 * for it. It has something visible in it, and none of the characters that can't be stored or that reorder the text
 * around them.
 */
export function workspaceNameOf(value: unknown): string | null {
  if (typeof value !== "string" || !value.isWellFormed()) return null;
  const name = value.normalize("NFC").replace(/\s+/g, " ").trim();
  if (name.length > MAX_WORKSPACE_NAME || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(name)) return null;
  return /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name) ? null : name;
}

/** Whether what someone typed names the workspace: compared as names are stored, which an older name may not be. */
export const sameWorkspaceName = (typed: string, name: string): boolean => (workspaceNameOf(typed) ?? typed.trim()) === (workspaceNameOf(name) ?? name.trim());
