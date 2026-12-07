/**
 * Access notices (docs/design/m2-sync.md, "Page bodies", revocation; M2 PR 6b). When access changes, `apps/server` sends
 * a Postgres NOTIFY on ACCESS_CHANNEL in the same transaction, so it is delivered only if the change commits.
 * `apps/sync` listens and re-checks the open connections a notice names:
 *
 * - `{ users }`: every connection of these users, for a membership or role change;
 * - `{ pages }`: every connection to these pages, for a trash or a move;
 * - `{ workspace }`: every connection to the workspace's pages, for a change across it (links switched off, PR 12).
 *
 * A notice carries ids only, never names or content. Postgres limits a payload to 8,000 bytes, so long lists are
 * split into several notices.
 */
export const ACCESS_CHANNEL = "fw_access";
/** Under Postgres's 8,000-byte limit, with room to spare. */
export const MAX_NOTICE_BYTES = 7_900;
/** Ids are 1 to 200 characters with no whitespace, as everywhere in the schema. */
const ID = /^\S{1,200}$/;

export type AccessNotice = { users: string[] } | { pages: string[] } | { workspace: string };
type Wire = { u: string[] } | { p: string[] } | { w: string };

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

function checkIds(ids: readonly string[]): void {
  for (const id of ids) if (typeof id !== "string" || !ID.test(id)) throw new RangeError(`not an id: ${JSON.stringify(id)}`);
}

/** The payloads for one change, each within MAX_NOTICE_BYTES. An empty list needs no notice. */
export function noticePayloads(notice: AccessNotice): string[] {
  if ("workspace" in notice) {
    checkIds([notice.workspace]);
    return [JSON.stringify({ w: notice.workspace } satisfies Wire)];
  }
  const [key, ids] = "users" in notice ? (["u", notice.users] as const) : (["p", notice.pages] as const);
  checkIds(ids);
  const unique = [...new Set(ids)];
  const out: string[] = [];
  let chunk: string[] = [];
  const wrap = (list: string[]) => JSON.stringify({ [key]: list });
  for (const id of unique) {
    if (chunk.length > 0 && bytes(wrap([...chunk, id])) > MAX_NOTICE_BYTES) {
      out.push(wrap(chunk));
      chunk = [];
    }
    chunk.push(id);
  }
  if (chunk.length > 0) out.push(wrap(chunk));
  return out;
}

/** Sends a change's notices on `db`, which should be the transaction making the change. */
export async function notifyAccess(db: { query: (sql: string, values: unknown[]) => Promise<unknown> }, notice: AccessNotice): Promise<void> {
  for (const payload of noticePayloads(notice)) await db.query("SELECT pg_notify($1, $2)", [ACCESS_CHANNEL, payload]);
}

/** A received payload, or null if it isn't one (a listener ignores what it can't read rather than failing). */
export function parseNotice(payload: string | undefined): AccessNotice | null {
  let wire: unknown;
  try {
    wire = JSON.parse(payload ?? "");
  } catch {
    return null;
  }
  if (wire === null || typeof wire !== "object" || Array.isArray(wire)) return null;
  const keys = Object.keys(wire);
  if (keys.length !== 1) return null;
  const value = (wire as Record<string, unknown>)[keys[0]!];
  const ids = (list: unknown): list is string[] => Array.isArray(list) && list.length > 0 && list.every((id) => typeof id === "string" && ID.test(id));
  if (keys[0] === "u" && ids(value)) return { users: value };
  if (keys[0] === "p" && ids(value)) return { pages: value };
  if (keys[0] === "w" && typeof value === "string" && ID.test(value)) return { workspace: value };
  return null;
}
