/** The page's `<meta>` naming the build it came from, which the app compares with its service worker's (updates.ts). */
export const VERSION_META = "app-version";

/** The product's name, as people see it (decision 0091). */
export const PRODUCT_NAME = "Decklepad";
export type Box = { x: number; y: number; w: number; h: number; r: number };
/** The app's mark, on its green: a heading, and two blocks beside each other under it, in parts of the icon's width. */
export const PRODUCT_MARK: readonly Box[] = [
  { x: 0.25, y: 0.27, w: 0.5, h: 0.13, r: 0.035 },
  { x: 0.25, y: 0.47, w: 0.2, h: 0.26, r: 0.035 },
  { x: 0.52, y: 0.47, w: 0.23, h: 0.26, r: 0.035 },
];
