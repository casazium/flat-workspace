/** The longest workspace name, in UTF-16 units; the database's own limit is the same number of characters. */
export const MAX_WORKSPACE_NAME = 200;

/** Reorders the text around it: refused, since a name with one isn't what it looks like. */
const REORDERS = /[\u202a-\u202e\u2066-\u2069]/u;
/** Characters nobody sees, often pasted along with a name. */
const UNSEEN = /\p{Cf}/gu;
/** The same, but for those that emoji and some scripts are written with: joiners, and the tags in a few flags. */
const NEEDLESS = /(?![\u200c\u200d\u{e0020}-\u{e007f}])\p{Cf}/gu;
/** Letters and signs that are drawn as nothing. */
const BLANK = /[\u115f\u1160\u2800\u3164\uffa0]/gu;

const spaced = (text: string) => text.normalize("NFC").replace(/\s+/g, " ").trim();

/**
 * A workspace's name as it's stored, or null when `value` can't be one. Accents are composed (NFC), characters nobody
 * sees are left out and each run of spaces or line breaks becomes one space, so the name someone sees is the one they'd
 * type: deleting a workspace asks for it. It has something visible in it, and none of the characters that can't be
 * stored or that reorder the text around them.
 */
export function workspaceNameOf(value: unknown): string | null {
  if (typeof value !== "string" || !value.isWellFormed() || REORDERS.test(value)) return null;
  const name = spaced(value.replace(NEEDLESS, ""));
  if (name.length > MAX_WORKSPACE_NAME || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(name.replace(BLANK, ""))) return null;
  return /\p{Cc}/u.test(name) ? null : name;
}

/** Whether what someone typed names the workspace: as they see it, whatever either was made with. */
export const sameWorkspaceName = (typed: string, name: string): boolean => spaced(typed.replace(UNSEEN, "")) === spaced(name.replace(UNSEEN, ""));
