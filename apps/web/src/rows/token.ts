/** Whose token this is, from its claims, unverified; null if it doesn't say. */
export function tokenOwner(token: string): string | null {
  try {
    const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub?: unknown } | null;
    return typeof claims?.sub === "string" ? claims.sub : null;
  } catch {
    return null;
  }
}

/** Whether a token may be this person's: false only when it says it's someone else's. */
export const mayBeFor = (token: string, userId: string): boolean => [null, userId].includes(tokenOwner(token));
