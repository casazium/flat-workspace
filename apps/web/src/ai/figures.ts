/**
 * A figure chat was given, put back as the table writes it (decision 0169). A model is told to copy it, and now and
 * then still writes 56 850 for 56,850. Only a figure the server worked out in this chat is touched, digit for digit,
 * and only where its thousands are parted by spaces: a comma or a point could be either mark, so those stay.
 */
export type Known = {
  /** By its digits, the whole part of each figure as it was written. */
  readonly whole: Map<string, string>;
  /** The mark this browser writes before decimals. */
  readonly point: string;
};
export const knownFigures = (point = new Intl.NumberFormat().formatToParts(1.5).find((p) => p.type === "decimal")!.value): Known => ({ whole: new Map(), point });

export function learnFigures(known: Known, written: readonly string[]): void {
  for (const figure of written) {
    const whole = /\d(?:.*\d)?/.exec(figure.split(known.point)[0]!)?.[0];
    // One without a mark in it is written the same everywhere.
    if (whole !== undefined && /\D/.test(whole)) known.whole.set(whole.replace(/\D/g, ""), whole);
  }
}

/** A number with spaces between its thousands, of any kind a model writes; then the mark before its decimals. */
const SPACED = /\d{1,3}(?:[ \u00a0\u2009\u202f]\d{2,3})+(?!\d)(?:[.,](?=\d))?/g;
/** What comes before the end of a longer number or a name, which isn't a number of its own. */
const JOINED = /[\p{L}\d_]$|\d[.,]$/u;

export function restyled(text: string, known: Known): string {
  if (known.whole.size === 0) return text;
  return text.replace(SPACED, (found, at: number) => {
    const whole = known.whole.get(found.replace(/\D/g, ""));
    if (whole === undefined || JOINED.test(text.slice(Math.max(0, at - 2), at))) return found;
    return /[.,]$/.test(found) ? whole + known.point : whole;
  });
}
