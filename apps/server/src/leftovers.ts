import type pg from "pg";

/**
 * Sign-in leftovers nothing reads once they've lapsed (decision 0108), deleted by the daily cleanup, so each keep below is a
 * minimum. Each is kept long enough to help with support:
 *
 * - **sessions** that expired, 30 days after they did, with the address and browser they recorded. The session list
 *   shows only live ones, and ending a session deletes it at once, as before;
 * - **sign-in code records** Better Auth keeps, a day after they expired (a code lasts at most 10 minutes);
 * - **Better Auth's rate-limit counts**, keyed by client address, a day after their last request (its windows are a
 *   minute at most), and our own sign-in code counts (decision 0095), a day after they were made (they count for an hour,
 *   and were deleted only when the same address asked again);
 * - **invite redemptions**, the 30-minute joining windows, 30 days after they closed.
 *
 * Nothing live is touched: a session that hasn't expired, a code still usable, a count still in its window.
 */

export const EXPIRED_SESSION_KEEP_DAYS = 30;
export const SIGN_IN_RECORD_KEEP_DAYS = 1;
export const REDEMPTION_KEEP_DAYS = 30;

const DAY = 86_400_000;
const before = (now: Date, days: number) => new Date(now.getTime() - days * DAY);

export type Pruned = { sessions: number; codes: number; limits: number; redemptions: number };

export async function pruneLeftovers(pool: Pick<pg.Pool, "query">, now = new Date()): Promise<Pruned> {
  const sessions = await pool.query('DELETE FROM auth."session" WHERE "expiresAt" < $1', [before(now, EXPIRED_SESSION_KEEP_DAYS)]);
  const codes = await pool.query('DELETE FROM auth."verification" WHERE "expiresAt" < $1', [before(now, SIGN_IN_RECORD_KEEP_DAYS)]);
  // Better Auth stores its last request as milliseconds since the epoch.
  const limits = await pool.query('DELETE FROM auth."rate_limit" WHERE "lastRequest" < $1', [before(now, SIGN_IN_RECORD_KEEP_DAYS).getTime()]);
  const counts = await pool.query("DELETE FROM app.code_request WHERE requested_at < $1", [before(now, SIGN_IN_RECORD_KEEP_DAYS)]);
  const redemptions = await pool.query("DELETE FROM app.invite_redemption WHERE expires_at < $1", [before(now, REDEMPTION_KEEP_DAYS)]);
  return { sessions: sessions.rowCount ?? 0, codes: codes.rowCount ?? 0, limits: (limits.rowCount ?? 0) + (counts.rowCount ?? 0), redemptions: redemptions.rowCount ?? 0 };
}
