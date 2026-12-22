/** The colours an option can have (decision 0124); styles.css has each for light and dark. */
export const TINTS = ["grey", "blue", "green", "amber", "violet", "rose"] as const;
export type Tint = (typeof TINTS)[number];
/** Their names, as a menu shows them. */
export const TINT_NAMES: Record<Tint, string> = { grey: "Grey", blue: "Blue", green: "Green", amber: "Amber", violet: "Violet", rose: "Rose" };

/** The names an option's stored colour may have, from an import or a later editor. */
const NAMED: Readonly<Record<string, Tint>> = {
  grey: "grey",
  gray: "grey",
  blue: "blue",
  green: "green",
  amber: "amber",
  yellow: "amber",
  orange: "amber",
  brown: "amber",
  violet: "violet",
  purple: "violet",
  rose: "rose",
  red: "rose",
  pink: "rose",
};

/** An option's colour: the stored one where it's a name known here, or one by its place among the property's options. */
export function optionTint(options: readonly { readonly id: string; readonly color?: string | undefined }[], id: unknown): Tint | undefined {
  const at = options.findIndex((o) => o.id === id);
  if (at === -1) return undefined;
  const color = options[at]!.color?.trim().toLowerCase();
  return (color !== undefined && Object.hasOwn(NAMED, color) ? NAMED[color] : undefined) ?? TINTS[at % TINTS.length];
}
