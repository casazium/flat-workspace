/**
 * The number rules of the semantics design, section 2. This file has no imports, so the
 * cross-engine test can load it directly into a browser.
 *
 * `add` and `subtract` return an infinity on overflow; `numberResult` in value.ts turns that into `#NUM!`.
 */

const bits = new DataView(new ArrayBuffer(8));

/** The value used wherever a number is compared, sorted, grouped, tested for wholeness, rounded or printed. */
export function canon(x: number): number {
  if (Number.isSafeInteger(x)) return x === 0 ? 0 : x;
  if (!Number.isFinite(x)) return x;
  const size = Math.abs(x);
  if (size >= 1e15 && size < 1e16) {
    // Not `floor(size + 0.5)`: near 2^52 that sum can itself round.
    const whole = Math.trunc(size);
    const rounded = size - whole >= 0.5 ? whole + 1 : whole;
    return x < 0 ? -rounded : rounded;
  }
  const result = Number(x.toPrecision(15));
  return Number.isFinite(result) ? result : x;
}

/** The spacing of doubles just above |x|, built from the bits because `Math.pow` is banned here. */
export function ulp(x: number): number {
  bits.setFloat64(0, Math.abs(x));
  const exponent = (bits.getUint32(0) >>> 20) & 0x7ff;
  if (exponent === 0x7ff) return Number.NaN;
  let high = 0;
  let low = 0;
  if (exponent > 52) {
    high = (exponent - 52) << 20;
  } else {
    const shift = Math.max(exponent, 1) - 1;
    if (shift >= 32) high = 1 << (shift - 32);
    else low = (1 << shift) >>> 0;
  }
  bits.setUint32(0, high);
  bits.setUint32(4, low);
  return bits.getFloat64(0);
}

/** Removes binary noise without moving a real fraction. */
export function snap(x: number): number {
  if (!Number.isFinite(x) || Math.abs(x) >= 1e14) return x;
  const c = canon(x);
  // The smaller magnitude's spacing, or the window would double at a power of two and break ordering.
  const window = 8 * ulp(Math.min(Math.abs(x), Math.abs(c)));
  return Math.abs(c - x) <= window ? c : x;
}

type Decimal = { digits: string; exponent: number };

/** The shortest decimal of |x| as integer digits and a power of ten, with no leading or trailing zeros. */
export function decimalOf(x: number): Decimal {
  const text = String(Math.abs(x));
  const e = text.indexOf("e");
  let mantissa = e < 0 ? text : text.slice(0, e);
  let exponent = e < 0 ? 0 : Number(text.slice(e + 1));
  const dot = mantissa.indexOf(".");
  if (dot >= 0) {
    exponent -= mantissa.length - dot - 1;
    mantissa = mantissa.slice(0, dot) + mantissa.slice(dot + 1);
  }
  let start = 0;
  while (start < mantissa.length && mantissa.charCodeAt(start) === 48) start++;
  let end = mantissa.length;
  while (end > start && mantissa.charCodeAt(end - 1) === 48) end--;
  return { digits: mantissa.slice(start, end), exponent: exponent + mantissa.length - end };
}

/** Built by repeated multiplication, because `**` is banned in the evaluator. */
export function powerOfTen(exponent: number): bigint {
  let result = 1n;
  for (let i = 0; i < exponent; i++) result *= 10n;
  return result;
}

/** A + B in exact decimal, or null when the result needs more than 15 significant digits. */
function exactSum(A: number, a: Decimal, B: number, b: Decimal): number | null {
  if (a.digits.length === 0) return B;
  if (b.digits.length === 0) return A;
  const low = Math.min(a.exponent, b.exponent);
  const topA = a.exponent + a.digits.length;
  const topB = b.exponent + b.digits.length;
  // Without this, 1e308 + 1e-308 would build a 600-digit integer only to reject it.
  if (a.exponent !== b.exponent && Math.abs(topA - topB) >= 2 && Math.max(topA, topB) - 1 - low > 15) return null;
  const scaledA = BigInt(a.digits) * powerOfTen(a.exponent - low);
  const scaledB = BigInt(b.digits) * powerOfTen(b.exponent - low);
  const sum = (A < 0 ? -scaledA : scaledA) + (B < 0 ? -scaledB : scaledB);
  const negative = sum < 0n;
  const text = String(negative ? -sum : sum);
  let end = text.length;
  while (end > 1 && text.charCodeAt(end - 1) === 48) end--;
  if (end > 15) return null;
  return Number(`${negative ? "-" : ""}${text.slice(0, end)}e${low + text.length - end}`);
}

/** A subnormal's shortest decimal isn't its value to 15 digits, and IEEE addition of subnormals is already exact. */
/** A finite double's exact value as an integer over a power of two. */
export function binaryFraction(x: number): { numerator: bigint; shift: bigint } {
  bits.setFloat64(0, Math.abs(x));
  const raw = bits.getBigUint64(0);
  const field = (raw >> 52n) & 0x7ffn;
  const mantissa = raw & 0xfffffffffffffn;
  const numerator = field === 0n ? mantissa : mantissa | (1n << 52n);
  const exponent = (field === 0n ? 1n : field) - 1075n;
  return exponent >= 0n ? { numerator: numerator << exponent, shift: 0n } : { numerator, shift: -exponent };
}

export const isSubnormal = (x: number) => x !== 0 && Math.abs(x) < 2.2250738585072014e-308;

function addRule(a: number, b: number): number {
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) {
    const sum = a + b;
    return sum === 0 ? 0 : sum;
  }
  if (!Number.isFinite(a) || !Number.isFinite(b)) return a + b;
  const A = canon(a);
  const B = canon(b);
  if (A === -B) return 0;
  if (!isSubnormal(A) && !isSubnormal(B)) {
    const decimalA = decimalOf(A);
    const decimalB = decimalOf(B);
    if (decimalA.digits.length <= 14 && decimalB.digits.length <= 14) {
      const exact = exactSum(A, decimalA, B, decimalB);
      if (exact !== null) return exact;
    }
  }
  const raw = a + b;
  return raw === 0 ? 0 : raw;
}

export function add(a: number, b: number): number {
  return addRule(a, b);
}

export function subtract(a: number, b: number): number {
  return addRule(a, -b);
}
