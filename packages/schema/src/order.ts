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

/**
 * A key strictly between `before` and `after` in byte order (M3 PR 4, a row moved by hand), or after `before` when
 * `after` is null, or before `after` when `before` is null. Keys already stored never change. The key it makes never
 * ends in "0", so there is always room after it and before its successors; it throws `RangeError` when there is no
 * key between the two (`before` isn't below `after`, or `after` is `before` followed by zeros) or it would pass the
 * maximum length.
 */
export function keyBetween(before: string | null, after: string | null): string {
  if (before !== null && !isKey(before)) throw new RangeError(`not a sort key: ${JSON.stringify(before)}`);
  if (after !== null && !isKey(after)) throw new RangeError(`not a sort key: ${JSON.stringify(after)}`);
  if (before !== null && after !== null && !(before < after)) throw new RangeError("the keys are not in order");
  if (after === null) return keyAfter(before);
  const key = between(before ?? "", after);
  if (key.length > MAX_KEY_LENGTH) throw new RangeError("no room between these sort keys");
  return key;
}

/** A key above `low` (which may be "", below everything) and below `high` (null: above everything). */
function between(low: string, high: string | null): string {
  const top = DIGITS.length;
  for (let i = 0; ; i++) {
    const prefix = low.slice(0, i);
    // Past the end of `low` its digit is -1, below every digit; past the end of `high` (null) it is `top`.
    const l = i < low.length ? DIGITS.indexOf(low[i]!) : -1;
    const h = high === null ? top : i < high.length ? DIGITS.indexOf(high[i]!) : -1;
    if (h === -1) throw new RangeError("no room between these sort keys");
    if (l === h) continue;
    // A digit strictly between them; never "0" as the last digit, which would leave no room below it.
    const lowest = Math.max(l + 1, 1);
    if (lowest <= h - 1) return prefix + DIGITS[Math.floor((lowest + h - 1) / 2)]!;
    if (l >= 0) return prefix + DIGITS[l]! + between(low.slice(i + 1), null);
    // `low` ends here and `high`'s digit is 0 or 1: go under it with a "0".
    return prefix + DIGITS[0]! + between("", h === 0 ? high!.slice(i + 1) : null);
  }
}
