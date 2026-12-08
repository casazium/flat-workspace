/**
 * Sibling order (moved from apps/server in M2 PR 10b, so the web app makes keys for pages it creates on the device): each page has a string key, and siblings sort by key (byte order, `COLLATE "C"` in Postgres).
 * M1 only appends, so a new key is the last sibling's key plus one, with carry. M2's moves add a key between two
 * neighbours without changing the keys already stored.
 */
export const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Four digits after the first leave room for 62^4 appends before a key grows. */
export const FIRST_KEY = "a0000";
export const MAX_KEY_LENGTH = 200;

export function isKey(key: string): boolean {
  return key.length > 0 && key.length <= MAX_KEY_LENGTH && [...key].every((c) => DIGITS.includes(c));
}

/** A key that sorts after `key`, or the first key when there is no sibling yet. */
export function keyAfter(key: string | null): string {
  if (key === null) return FIRST_KEY;
  if (!isKey(key)) throw new RangeError(`not a sort key: ${JSON.stringify(key)}`);
  const top = DIGITS.length - 1;
  for (let i = key.length - 1; i >= 0; i--) {
    const digit = DIGITS.indexOf(key[i]!);
    if (digit < top) return key.slice(0, i) + DIGITS[digit + 1]! + "0".repeat(key.length - i - 1);
  }
  // Every digit is the largest: a longer key sorts after its own prefix.
  if (key.length >= MAX_KEY_LENGTH) throw new RangeError("no room after this sort key");
  return `${key}1`;
}
