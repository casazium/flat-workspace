/**
 * A figure chat was given, put back as the table writes it (decision 0169). A model is told to copy it, and now and
 * then still writes 56 850 for 56,850. An odd-looking number is better than a wrong one, so this touches only a figure
 * the server worked out in this chat, digit for digit, and only where its thousands are parted by thin or unbroken
 * spaces: a comma or a point could be either mark, and an ordinary space may part two numbers.
 */
export type Known = {
  /** By its digits, the whole part of each figure as it was written. */
  readonly whole: Map<string, string>;
  /** The mark this browser writes before decimals. */
  readonly point: string;
};
const OWN_POINT = new Intl.NumberFormat().formatToParts(1.5).find((p) => p.type === "decimal")!.value;
export const knownFigures = (point = OWN_POINT): Known => ({ whole: new Map(), point });

export function learnFigures(known: Known, written: readonly string[]): void {
  for (const figure of written) {
    const whole = /\d(?:.*\d)?/.exec(figure.split(known.point)[0]!)?.[0];
    // One without a mark in it is written the same everywhere.
    if (whole !== undefined && /\D/.test(whole)) known.whole.set(whole.replace(/\D/g, ""), whole);
  }
}

/** Code and a link's name, which stay as they are; or a number with such spaces in it, and any decimals. */
const PART = /```[^]*?(?:```|$)|`[^`\n]+`|\[[^\]\n]{1,500}\]\(|(\d{1,3}(?:[\u00a0\u2009\u202f]\d{2,3})+)(?!\d)(?:[.,](\d+))?/g;
/** What comes before the end of a longer number, a time, a date or a name, which isn't a number of its own. */
const JOINED = /[\p{L}\d_]$|\d[.,:/'’-]$/u;
/** More of a number after it: one of a list, then, or marks that can't be told apart. */
const GOES_ON = /^[.,]?[\u00a0\u2009\u202f]?\d/;
const THREES = /^\d{1,3}(?:\D\d{3})+$/;

export function restyled(text: string, known: Known): string {
  if (known.whole.size === 0) return text;
  return text.replace(PART, (found: string, spaced: string | undefined, decimals: string | undefined, at: number) => {
    const whole = spaced === undefined ? undefined : known.whole.get(spaced.replace(/\D/g, ""));
    if (spaced === undefined || whole === undefined) return found;
    // Parted where the figure is, or by thousands; "12 34" isn't 1,234.
    if (!THREES.test(spaced) && spaced.replace(/\D/g, " ") !== whole.replace(/\D/g, " ")) return found;
    if (JOINED.test(text.slice(Math.max(0, at - 2), at)) || GOES_ON.test(text.slice(at + found.length, at + found.length + 3))) return found;
    // Three digits after a mark may be thousands again.
    if (decimals?.length === 3) return found;
    return decimals === undefined ? whole : whole + known.point + decimals;
  });
}
