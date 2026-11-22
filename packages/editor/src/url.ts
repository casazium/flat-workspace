const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** True for absolute http, https and mailto URLs. Rejects javascript:, data:, relative and malformed URLs. */
export function isSafeUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() !== value || value === "") return false;
  try {
    return SAFE_PROTOCOLS.has(new URL(value).protocol);
  } catch {
    return false;
  }
}
