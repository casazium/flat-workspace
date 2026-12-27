/**
 * How a number is written for a person, in their own style: `5,628,000` for some, `5.628.000` for others. The table and
 * chat share it, so a total chat gives looks like the cells above it (decision 0169).
 */
export type NumberFormat = "plain" | "percent" | "currency";
export type NumberStyle = {
  /** A number as a cell of that format shows it. Text is for one past what JavaScript's numbers hold exactly. */
  readonly cell: (value: number | string, format?: NumberFormat) => string;
  /** An average, which can go on for ever: to two decimals, or three digits that count when it is small. */
  readonly average: (value: number | string, format?: NumberFormat) => string;
};

/** The style of a locale: the reader's own when there is none, as in a browser. */
export function numberStyle(locale?: string): NumberStyle {
  const make = (options: Intl.NumberFormatOptions) => new Intl.NumberFormat(locale, options);
  const amounts = make({ minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cells = { plain: make({ maximumFractionDigits: 10 }), percent: make({ style: "percent", maximumFractionDigits: 10 }), currency: amounts };
  const short = { maximumFractionDigits: 2, maximumSignificantDigits: 3, roundingPriority: "morePrecision" } as const;
  const averages = { plain: make(short), percent: make({ style: "percent", ...short }), currency: amounts };
  const write = (by: Record<NumberFormat, Intl.NumberFormat>) => (value: number | string, format: NumberFormat = "plain") => by[format].format(value as number);
  return { cell: write(cells), average: write(averages) };
}

/** The style this browser writes numbers in, as a locale: with its digits, which can be the person's own choice. */
export function ownLocale(): string {
  const { locale, numberingSystem } = new Intl.NumberFormat().resolvedOptions();
  return new Intl.Locale(locale, { numberingSystem }).toString();
}

/** Longer than any locale a browser names. */
const MAX_LOCALE = 60;
/** The style a request named, or null when it named none that is known here: a guess could be read as another number. */
export function styleNamed(locale: unknown): NumberStyle | null {
  if (typeof locale !== "string" || locale === "" || locale.length > MAX_LOCALE) return null;
  try {
    return Intl.NumberFormat.supportedLocalesOf(locale).length === 0 ? null : numberStyle(locale);
  } catch {
    // Not a locale at all.
    return null;
  }
}
