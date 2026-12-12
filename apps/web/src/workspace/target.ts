/**
 * The place in a page a notification opens (M5 PR 2): a comment thread or a block, carried in the address's hash, as
 * `/p/<page>#thread=<id>` or `#block=<id>`, so a link to it works from anywhere (M5 PR 3's email among them).
 */
export type Target = { kind: "thread" | "block"; id: string };

export function targetOf(hash: string): Target | null {
  const match = /^#(thread|block)=(.+)$/.exec(hash);
  if (match === null) return null;
  try {
    return { kind: match[1] as Target["kind"], id: decodeURIComponent(match[2]!) };
  } catch {
    return null;
  }
}

export const hashOf = (target: Target | null): string => (target === null ? "" : `#${target.kind}=${encodeURIComponent(target.id)}`);
