/**
 * The beta terms and privacy notice in force (decision 0107). Everyone accepts this version before they use a
 * workspace: when they join one, or at their next visit after it changes. It's the terms' "last updated" date, so a
 * new version is a new date, and everyone is asked again.
 */
export const TERMS_VERSION = "2026-12-20";

/** Whether a version names a day, as YYYY-MM-DD; anything else can't be one the server ever asked for. */
export function isTermsVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
}
