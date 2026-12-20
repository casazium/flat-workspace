import { TERMS_VERSION, isTermsVersion } from "@workspace/schema/terms";
import type pg from "pg";

/**
 * Accepting the beta terms (decision 0107). Joining a workspace needs the version in force accepted, and the app asks
 * anyone who hasn't before it opens a workspace. Each acceptance is kept, with its date, as the record of what the
 * person agreed to.
 */

type Queryable = Pick<pg.Pool, "query">;

/** Why a join was refused: the app shows the checkbox and asks again. */
export const TERMS_REQUIRED = "accept the beta terms and privacy notice to continue";
/** The app was showing an earlier version: it reloads and shows the new one. */
export const TERMS_CHANGED = "the beta terms have changed since this page opened; reload to read the new version";

export class TermsError extends Error {
  override name = "TermsError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Whether the account has accepted the version in force. */
export async function hasAcceptedTerms(db: Queryable, userId: string, version = TERMS_VERSION): Promise<boolean> {
  return (await db.query("SELECT 1 FROM meta.terms_acceptance WHERE user_id = $1 AND version = $2", [userId, version])).rowCount === 1;
}

/**
 * Records the account's acceptance of `version`, which must be the one in force; accepting again keeps the first
 * date. Returns the version accepted.
 */
export async function acceptTerms(db: Queryable, userId: string, version: unknown, current = TERMS_VERSION): Promise<string> {
  if (!isTermsVersion(version)) throw new TermsError(400, "the terms' version is a date, as YYYY-MM-DD");
  if (version !== current) throw new TermsError(409, TERMS_CHANGED);
  await db.query("INSERT INTO meta.terms_acceptance (user_id, version) VALUES ($1, $2) ON CONFLICT (user_id, version) DO NOTHING", [userId, version]);
  return version;
}

/**
 * Before a join: records `version` if one was sent, else checks an earlier acceptance of the version in force, and
 * refuses with 428 (precondition required; 403 already means an expired invite to the app) if there's none.
 */
export async function requireTerms(db: Queryable, userId: string, version: unknown, current = TERMS_VERSION): Promise<void> {
  if (version !== undefined) {
    await acceptTerms(db, userId, version, current);
    return;
  }
  if (!(await hasAcceptedTerms(db, userId, current))) throw new TermsError(428, TERMS_REQUIRED);
}
